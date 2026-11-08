/**
 * <skin-viewer>: a web component that shows one CS2 weapon skin in 3D.
 *
 *   <script type="module" src="https://.../viewer/skin-viewer.js"></script>
 *   <skin-viewer assets="https://.../assets/" weapon="weapon_ak47" paint="aq_oiled" seed="661" wear="0.15"></skin-viewer>
 *
 * Attributes: assets, weapon, paint, seed, wear, variant ("hd" | "legacy"), quality ("auto" | "high" | "low"),
 * or inspect (a CS2 inspect link that carries the item data; it overrides weapon, paint, seed and wear),
 * stattrak (a kill count: shows the StatTrak module and its counter; inspect links carry it),
 * agent (item_<defindex>: the "equipped" view, the agent holding the item; pose: a poses/index.json name),
 * anim (the first-person inspect animation: "1" for the weapon's first clip, or a clip name; it loops),
 * stickers and keychains (JSON lists, as decodeInspectLink returns them: [{ slot, stickerId, wear,
 * rotation, offsetX, offsetY }], [{ stickerId, pattern, offsetX, offsetY, offsetZ }]; inspect links carry them),
 * background: a preset (studio, night, dusk, forest, light; viewer/backgrounds.js), a color, one of
 * the game's scenes (italy, dust2, mirage...; environments/index.json) or transparent (the
 * default: the page shows through). It can change at any time.
 * Changing seed or wear re-paints without loading anything. Drag to turn the item (any way, the
 * camera and lights stay), right-drag (or
 * middle-drag, shift + drag, two fingers) to move, wheel or pinch to zoom (towards the pointer
 * or the fingers).
 *
 * Events: "skin-load" (detail: { weapon, paint, seed, wear, ms }) when an item is on screen,
 * "skin-upgrade" when its full-resolution version replaces the first, lighter one,
 * "skin-error" (detail: Error).
 * Methods: snapshot(type = "image/webp", quality = 0.92) -> Promise<Blob>.
 */

import { decodeInspectLink, itemFromInspect } from "../core/inspect.js";
import { SkinEngine } from "../render/engine.js";
import { backgroundColors, backgroundCss } from "./backgrounds.js";

const ITEM_ATTRIBUTES = ["weapon", "paint", "seed", "wear", "variant", "inspect", "stattrak", "stickers", "keychains", "agent", "pose", "anim"];

const jsonList = text => { try { const v = JSON.parse(text ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };

class SkinViewer extends HTMLElement {
  static observedAttributes = ["assets", "quality", "background", ...ITEM_ATTRIBUTES];

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host { display: block; position: relative; width: 100%; aspect-ratio: 16 / 9; touch-action: none; }
      canvas, .backdrop { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
      canvas { cursor: grab; }
      canvas:active { cursor: grabbing; }
    </style><div class="backdrop" part="backdrop"></div><canvas part="canvas"></canvas>`;
    this.backdrop = root.querySelector(".backdrop");
    this.canvas = root.querySelector("canvas");
    this.engine = null;
    this.pending = null;
  }

  connectedCallback() {
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this);
    // items that move by themselves (liquids) are animated only while on screen
    this.visible = true;
    this.visibilityObserver = new IntersectionObserver(([entry]) => {
      this.visible = entry.isIntersecting;
      this.animate();
    });
    this.visibilityObserver.observe(this);
    this.attachControls();
    this.update();
  }

  disconnectedCallback() {
    this.resizeObserver?.disconnect();
    this.visibilityObserver?.disconnect();
    // Browsers keep only a few WebGL contexts alive: free this one when the element leaves the
    // page (unless it is only moved, i.e. connected again right away).
    setTimeout(() => {
      if (this.isConnected || !this.engine) return;
      this.engine.gl.getExtension("WEBGL_lose_context")?.loseContext();
      this.engine = null;
    }, 0);
  }

  attributeChangedCallback(name) {
    if (name === "background") {
      this.applyBackground();
      return;
    }
    if (this.isConnected) this.update();
  }

  get item() {
    return {
      weapon: this.getAttribute("weapon"),
      paint: this.getAttribute("paint") || null,
      seed: Number(this.getAttribute("seed") ?? 0),
      wear: Number(this.getAttribute("wear") ?? 0),
      variant: this.getAttribute("variant") || undefined,
      stattrak: this.getAttribute("stattrak") ?? undefined,  // the counter value: shows the StatTrak module
      stickers: jsonList(this.getAttribute("stickers")),
      keychains: jsonList(this.getAttribute("keychains")),
      agent: this.getAttribute("agent") || undefined,
      pose: this.getAttribute("pose") || undefined,
      inspect: this.getAttribute("anim") ? (this.getAttribute("anim") === "1" ? true : this.getAttribute("anim")) : undefined,
    };
  }

  /**
   * Coalesces attribute changes: attributes set in the same task are applied together,
   * at most one load is in flight, and the last request wins.
   */
  update() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.run();
    });
  }

  run() {
    if (this.pending) {
      this.again = true;
      return;
    }
    this.pending = this.apply().catch(error => {
      this.dispatchEvent(new CustomEvent("skin-error", { detail: error }));
      console.error(error);
    }).finally(() => {
      this.pending = null;
      if (this.again) {
        this.again = false;
        this.run();
      }
    });
  }

  async apply() {
    const inspect = this.getAttribute("inspect");
    if (!this.getAttribute("weapon") && !inspect) return;
    if (!this.engine) {
      this.engine = await SkinEngine.create(this.canvas, {
        assets: this.getAttribute("assets") ?? "assets/",
        quality: this.getAttribute("quality") ?? "auto",
        preserveDrawingBuffer: true,
        onUpgrade: item => this.dispatchEvent(new CustomEvent("skin-upgrade", { detail: { weapon: item.weapon, paint: item.paint } })),
      });
      this.resize();
      this.applyBackground();
    }
    const own = this.item;
    const item = inspect
      ? { ...itemFromInspect(decodeInspectLink(inspect), await this.engine.fetchJson("index.json")), agent: own.agent, pose: own.pose, inspect: own.inspect }
      : own;
    const start = performance.now();
    const loaded = this.engine.item;
    const sameModel = loaded && loaded.weapon === item.weapon && !item.weapon.startsWith("@") && loaded.paint === item.paint && (!item.variant || loaded.variant === item.variant)
      && JSON.stringify(loaded.keychains ?? []) === JSON.stringify(item.keychains ?? [])  // a charm is a model: a new load
      && (loaded.agent ?? undefined) === item.agent && (loaded.pose ?? undefined) === item.pose && !loaded.anim && !item.inspect;
    if (sameModel) {
      // Changes in quick succession (a slider being dragged) are painted as drafts; the last one
      // is painted again in full once they stop.
      const now = performance.now();
      const draft = now - (this.lastChange ?? -Infinity) < 250;
      this.lastChange = now;
      clearTimeout(this.finalTimer);
      if (draft) this.finalTimer = setTimeout(() => { this.lastChange = -Infinity; this.run(); }, 250);
      await this.engine.setItem(item, { draft });
      await this.engine.idle();  // the next repaint waits for the GPU: no backlog on slow GPUs
    } else await this.engine.load(item);
    this.dispatchEvent(new CustomEvent("skin-load", { detail: { ...item, ms: performance.now() - start } }));
    this.animate();
  }

  /** Repaints every frame while the item moves by itself (a liquid) and is on screen. */
  animate() {
    if (this.animating || !this.visible || !this.engine?.animated()) return;
    this.animating = true;
    const frame = now => {
      if (!this.isConnected || !this.visible || !this.engine?.animated()) {
        this.animating = false;
        return;
      }
      this.engine.tick(now / 1000);
      this.engine.render();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  /**
   * background: a preset or a color, drawn behind the canvas (and seen through glass), or the
   * name of a game scene (engine.setEnvironment: "italy", "dust2"...), drawn by the engine.
   */
  applyBackground() {
    const value = this.getAttribute("background");
    const css = backgroundCss(value);
    this.backdrop.style.background = css ?? "transparent";
    if (!this.engine) return;
    this.engine.setBackdrop(backgroundColors(value));
    this.engine.setEnvironment(css === null ? value : null).catch(error => this.dispatchEvent(new CustomEvent("skin-error", { detail: error })));
  }

  resize() {
    if (!this.engine) return;
    const rect = this.getBoundingClientRect();
    this.engine.resize(rect.width, rect.height, Math.min(globalThis.devicePixelRatio || 1, 2));
  }

  /** Puts the item back as it was first shown: turned, moved and zoomed as at the start. */
  resetView() {
    if (!this.engine?.item) return;
    this.engine.frame();
    this.engine.render();
  }

  /** Zooms by `factor` keeping the scene point under the page coordinates (clientX, clientY) in place. */
  zoomAt(factor, clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * 2 - 1;
    const y = 1 - ((clientY - rect.top) / rect.height) * 2;
    this.engine?.zoomAt(factor, x, y);
  }

  attachControls() {
    if (this.controlsAttached) return;
    this.controlsAttached = true;
    const pointers = new Map();
    let pinch = 0;
    const orbit = () => this.engine?.orbit;
    const redraw = () => requestAnimationFrame(() => this.engine?.render());

    // Left drag turns; right or middle drag (or shift + left) moves the item; two fingers zoom and move.
    let moving = false, middle = null;
    const pan = (dx, dy) => {
      const rect = this.canvas.getBoundingClientRect();
      this.engine?.pan((2 * dx) / rect.width, (-2 * dy) / rect.height);
    };
    this.canvas.addEventListener("contextmenu", e => e.preventDefault());
    this.canvas.addEventListener("mousedown", e => { if (e.button === 1) e.preventDefault(); });  // no auto-scroll
    this.canvas.addEventListener("auxclick", e => e.preventDefault());
    this.canvas.addEventListener("pointerdown", e => {
      this.canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, [e.clientX, e.clientY]);
      moving = e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey);
    });
    this.canvas.addEventListener("pointermove", e => {
      const o = orbit();
      const last = pointers.get(e.pointerId);
      if (!o || !last) return;
      if (pointers.size === 1) {
        if (moving) pan(e.clientX - last[0], e.clientY - last[1]);
        else {
          this.engine.turn((e.clientX - last[0]) * 0.006, (e.clientY - last[1]) * 0.006);  // the item turns, as in the game
        }
      }
      pointers.set(e.pointerId, [e.clientX, e.clientY]);
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        if (middle) pan(mid[0] - middle[0], mid[1] - middle[1]);
        if (pinch) this.zoomAt(pinch / d, mid[0], mid[1]);  // towards the fingers
        pinch = d;
        middle = mid;
      }
      redraw();
    });
    const release = e => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) { pinch = 0; middle = null; }
      if (!pointers.size) moving = false;
    };
    this.canvas.addEventListener("pointerup", release);
    this.canvas.addEventListener("pointercancel", release);
    this.canvas.addEventListener("wheel", e => {
      const o = orbit();
      if (!o) return;
      e.preventDefault();
      this.zoomAt(Math.exp(e.deltaY * 0.001), e.clientX, e.clientY);  // towards the pointer
      redraw();
    }, { passive: false });
  }

  /** The current view as an image. */
  snapshot(type = "image/webp", quality = 0.92) {
    this.engine?.render();
    return new Promise(resolve => this.canvas.toBlob(resolve, type, quality));
  }
}

if (!customElements.get("skin-viewer")) customElements.define("skin-viewer", SkinViewer);

export { SkinViewer };
