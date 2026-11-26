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
 * anim (the first-person inspect animation: "1" for the weapon's first clip, or a clip name: played
 * once when shown, then held at its last frame; playInspect() plays it again, togglePause() pauses it),
 * gloves (worn instead of the agent's own, in the equipped view and in first person:
 * "sporty_gloves,<paint>,<seed>,<wear>", JSON { "weapon", "paint", "seed", "wear" }, or an inspect link of gloves),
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
 * "inspect-end" when the inspect animation has played to its end,
 * "skin-error" (detail: Error).
 * Methods: snapshot(type = "image/webp", quality = 0.92) -> Promise<Blob>, playInspect(), togglePause()
 * (returns whether it is now paused), inspectClips() -> [{ name, label }] (the weapon's inspect animations),
 * preloadAgent(name) (downloads an agent whole, so that showing it is then immediate), prefetch(item) (starts
 * downloading what showing an item will need, e.g. { weapon, paint, agent, inspect: true } for its first-person view).
 */

import { decodeInspectLink, itemFromInspect } from "../core/inspect.js";
import { SkinEngine } from "../render/engine.js";
import { backgroundColors, backgroundCss } from "./backgrounds.js";

const ITEM_ATTRIBUTES = ["weapon", "paint", "seed", "wear", "variant", "inspect", "stattrak", "stickers", "keychains", "agent", "pose", "anim", "gloves"];

const jsonList = text => { try { const v = JSON.parse(text ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };

/** The gloves attribute: { weapon, paint, seed, wear } from JSON or a gloves inspect link; null if none. */
function parseGloves(text, index) {
  try {
    const [weapon, paint, seed, wear] = text.split(",");  // short form: weapon,paint,seed,wear
    const v = /^\s*[{]/.test(text) ? JSON.parse(text) : index.weapons[weapon] ? { weapon, paint: paint || null, seed, wear }
      : itemFromInspect(decodeInspectLink(text), index);
    return index.weapons[v?.weapon]?.kind === "gloves"
      ? { weapon: v.weapon, paint: v.paint ?? null, seed: Number(v.seed) || 0, wear: Number(v.wear) || 0 } : null;
  } catch { return null; }
}

/** Whether the loaded worn gloves are the pair asked for (they only show on arms); their pattern and float are a repaint. */
const sameGloves = (worn, gloves, armed) => !armed || ((worn?.weapon ?? null) === (gloves?.weapon ?? null) && (worn?.paint ?? null) === (gloves?.paint ?? null));

class SkinViewer extends HTMLElement {
  static observedAttributes = ["assets", "quality", "background", ...ITEM_ATTRIBUTES];

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `<style>
      :host { display: block; position: relative; width: 100%; aspect-ratio: 16 / 9; touch-action: none; }
      canvas, .backdrop { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
      .backdrop { overflow: hidden; }
      .backdrop > img, .backdrop > video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
      canvas { cursor: grab; }
      canvas:active { cursor: grabbing; }
    </style><div class="backdrop" part="backdrop"></div><canvas part="canvas"></canvas>`;
    this.backdrop = root.querySelector(".backdrop");
    this.canvas = root.querySelector("canvas");
    this.engine = null;
    this.pending = null;
    this.playback = { start: 0, pausedAt: null };  // the inspect animation's clock
    this.scale = 1;  // resolution scale while animating (lowered when frames take too long)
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
    // wheel="click": the wheel zooms only once the viewer has been clicked, until a click elsewhere
    // (a page that scrolls past the viewer is not caught by it)
    this.outside = e => { if (!e.composedPath().includes(this)) this.active = false; };
    document.addEventListener("pointerdown", this.outside, true);
    this.update();
  }

  disconnectedCallback() {
    this.resizeObserver?.disconnect();
    this.visibilityObserver?.disconnect();
    document.removeEventListener("pointerdown", this.outside, true);
    // Browsers keep only a few WebGL contexts alive: free this one when the element leaves the
    // page (unless it is only moved, i.e. connected again right away).
    setTimeout(() => {
      if (this.isConnected || !this.engine) return;
      this.engine.gl.getExtension("WEBGL_lose_context")?.loseContext();
      this.engine = null;
    }, 0);
  }

  attributeChangedCallback(name, old, value) {
    if (old === value) return;  // set again to the same value: nothing to redo (a scene's video would start over)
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
      gloves: this.getAttribute("gloves") || undefined,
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
        onUpgrade: item => this.dispatchEvent(new CustomEvent("skin-upgrade", { detail: { weapon: item.weapon, paint: item.paint } })),
      });
      this.resize();
      this.applyBackground();
    }
    this.engine.fill = Number(this.getAttribute("fill")) || 1;
    const own = this.item;
    const index = inspect || own.gloves ? await this.engine.fetchJson("index.json") : null;
    const gloves = own.gloves ? parseGloves(own.gloves, index) : null;
    const item = inspect
      ? { ...itemFromInspect(decodeInspectLink(inspect), index), agent: own.agent, pose: own.pose, inspect: own.inspect, gloves }
      : { ...own, gloves };
    const start = performance.now();
    const loaded = this.engine.item;
    // a sticker card: the same sticker with another wear (scrape) is a repaint
    const sameCard = item.weapon === "@card" && (loaded?.stickers?.[0]?.id ?? null) === (item.stickers?.[0]?.stickerId ?? item.stickers?.[0]?.id ?? null);
    const sameModel = loaded && loaded.weapon === item.weapon && (!item.weapon.startsWith("@") || sameCard) && loaded.paint === item.paint && (!item.variant || loaded.variant === item.variant)
      && JSON.stringify(loaded.keychains ?? []) === JSON.stringify(item.keychains ?? [])  // a charm is a model: a new load
      && sameGloves(loaded.worn, item.gloves, (loaded.agent || loaded.anim) && loaded.weaponData.kind !== "gloves")
      && (loaded.agent ?? undefined) === (loaded.anim ? undefined : item.agent) && (loaded.pose ?? undefined) === item.pose
      // in first person: the same clip and arms (a new seed or wear is a repaint)
      && (loaded.anim ? Boolean(item.inspect) && (item.inspect === true || item.inspect === loaded.anim.header.name) && (loaded.armsAgent ?? undefined) === item.agent
        : !item.inspect);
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
    } else {
      const before = this.engine.item?.anim;
      await this.engine.load(item);
      // a new inspect animation (another clip, weapon or agent) plays from its start
      if (this.engine.item?.anim && this.engine.item.anim !== before) this.playInspect();
    }
    this.dispatchEvent(new CustomEvent("skin-load", { detail: { ...item, ms: performance.now() - start } }));
    this.animate();
  }

  /** Plays the inspect animation from its start. */
  playInspect() {
    this.playback = { start: performance.now(), pausedAt: null, ended: false };
    this.animate();
  }

  /** Pauses or resumes the inspect animation; returns whether it is now paused. */
  togglePause() {
    const p = this.playback;
    if (p.pausedAt === null) p.pausedAt = performance.now();
    else {
      p.start += performance.now() - p.pausedAt;
      p.pausedAt = null;
    }
    this.animate();
    return p.pausedAt !== null;
  }

  get paused() { return this.playback.pausedAt !== null; }

  /** The weapon's inspect animations: [{ name, label }] (empty before an item is loaded). */
  async inspectClips(weapon = this.engine?.item?.weapon) {
    return this.engine && weapon ? this.engine.inspectClips(weapon) : [];
  }

  /** Starts downloading an item's descriptions and mesh (e.g. while hovering it in a menu). */
  prefetch(item) {
    this.engine?.prefetch(item);
  }

  /** Downloads an agent whole (body and arms, full resolution), so that showing it is immediate. */
  preloadAgent(name) {
    return this.engine?.preloadAgent(name).catch(() => {});
  }

  /** Seconds into the inspect animation, and whether it is still moving. */
  inspectClock() {
    const p = this.playback;
    const duration = this.engine.inspectDuration();
    const elapsed = ((p.pausedAt ?? performance.now()) - p.start) / 1000;
    // once over, the hands keep moving where the weapon has an idle loop (knives)
    const idles = this.engine.inspectIdles();
    const t = idles ? elapsed : Math.min(duration, elapsed);
    if (t >= duration && !p.ended && p.pausedAt === null) {
      p.ended = true;
      this.dispatchEvent(new CustomEvent("inspect-end"));
    }
    return { t, moving: p.pausedAt === null && (idles || t < duration) };
  }

  /** Repaints every frame while the item moves by itself (a liquid) and is on screen. */
  animate() {
    if (this.animating || !this.visible || !this.engine?.animated()) return;
    this.animating = true;
    let last = null, slow = 0, fast = 0;
    const frame = now => {
      const engine = this.engine;
      const liquid = engine?.item?.parts.some(p => p.liquidValues);
      const clock = engine?.item?.anim ? this.inspectClock() : null;
      engine && clock && (engine.inspectTime = clock.t);
      if (!this.isConnected || !this.visible || !engine?.animated() || (!liquid && !clock?.moving)) {
        this.animating = false;
        if (engine) {
          this.setScale(1);  // still: the full resolution again
          engine.render();
        }
        return;
      }
      // Frames that take too long (a slow GPU, a large screen): the resolution goes down while
      // things move, and back up when the GPU keeps up.
      if (last !== null) {
        const dt = now - last;
        this.frameMs = this.frameMs ? this.frameMs * 0.9 + dt * 0.1 : dt;  // smoothed, for stats
        slow = dt > 24 ? slow + 1 : 0;
        fast = dt < 18 ? fast + 1 : 0;
        if (slow >= 6 && this.scale > 0.5) { this.setScale(this.scale * 0.8); slow = 0; }
        if (fast >= 90 && this.scale < 1) { this.setScale(this.scale * 1.15); fast = 0; }
      }
      last = now;
      engine.tick(now / 1000);
      engine.render();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  /** What the animation achieves: { fps, scale (resolution while moving), pixels, gpu }. */
  get stats() {
    const gl = this.engine?.gl;
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    return { fps: this.frameMs ? Math.round(1000 / this.frameMs) : null, scale: this.scale,
      pixels: this.canvas.width + "x" + this.canvas.height, gpu: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null };
  }

  setScale(scale) {
    scale = Math.min(1, Math.max(0.75, scale));
    if (scale === this.scale) return;
    this.scale = scale;
    this.resize();
  }

  /**
   * background: a preset or a color, drawn behind the canvas (and seen through glass), or the
   * name of a game scene (engine.setEnvironment: "italy", "dust2"...), drawn by the engine.
   */
  applyBackground() {
    const value = this.getAttribute("background");
    const css = backgroundCss(value);
    this.backdrop.style.background = css ?? "transparent";
    this.showScene(css === null ? value : null);
    if (!this.engine) return;
    this.engine.setBackdrop(backgroundColors(value));
    this.engine.setEnvironment(css === null ? value : null).catch(error => this.dispatchEvent(new CustomEvent("skin-error", { detail: error })));
  }

  /**
   * A scene filmed in the game ("flat" in environments/index.json): its picture behind the canvas
   * at once, then its video loop once the item is shown (paused while the viewer is off screen; not
   * loaded when the visitor asks for less motion or to save data). The engine takes its light.
   */
  async showScene(name) {
    const token = (this.sceneToken = (this.sceneToken ?? 0) + 1);
    const assets = this.getAttribute("assets") ?? "assets/";
    this.sceneIndex ??= fetch(`${assets}environments/index.json`).then(r => r.json()).catch(() => ({}));
    const entry = name ? (await this.sceneIndex)[name] : null;
    if (token !== this.sceneToken) return;
    this.backdrop.replaceChildren();
    this.sceneObserver?.disconnect();
    if (!entry || entry.imageKind !== "flat") return;
    // the 4K picture and loop only where the viewer shows more than 1080p (a phone loads the small ones)
    const rect = this.getBoundingClientRect(), dpr = globalThis.devicePixelRatio || 1;
    const big = rect.width * dpr > 2048 || rect.height * dpr > 1152;
    const img = document.createElement("img");
    img.src = assets + (big && entry.image4k ? entry.image4k : entry.image);
    img.alt = "";
    img.decoding = "async";
    this.backdrop.append(img);
    const calm = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches || navigator.connection?.saveData;
    const files = big && entry.video4k ? entry.video4k : entry.video;
    if (!files || calm) return;
    // The loop is asked for once the item is on screen: its megabytes must not slow the first picture down.
    const play = () => {
      if (token !== this.sceneToken) return;
      const video = document.createElement("video");
      Object.assign(video, { muted: true, loop: true, playsInline: true, autoplay: true, preload: "auto", poster: img.src });
      video.setAttribute("muted", "");
      for (const [type, file] of [["video/webm", files.webm], ["video/mp4", files.mp4]]) {
        if (!file) continue;
        const source = document.createElement("source");
        source.type = type;
        source.src = assets + file;
        video.append(source);
      }
      video.addEventListener("playing", () => { if (token === this.sceneToken) img.remove(); }, { once: true });
      this.backdrop.append(video);
      // off screen: paused (a page full of viewers decodes only what is seen)
      this.sceneObserver = new IntersectionObserver(([e]) => (e.isIntersecting ? video.play().catch(() => {}) : video.pause()));
      this.sceneObserver.observe(this);
    };
    if (this.engine?.item) play();
    else this.addEventListener("skin-load", play, { once: true });
  }

  resize() {
    if (!this.engine) return;
    const rect = this.getBoundingClientRect();
    this.engine.resize(rect.width, rect.height, Math.min(globalThis.devicePixelRatio || 1, 2) * this.scale);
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
      this.active = true;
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
      if (!o || (this.getAttribute("wheel") === "click" && !this.active)) return;  // the page scrolls
      e.preventDefault();
      this.zoomAt(Math.exp(e.deltaY * 0.001), e.clientX, e.clientY);  // towards the pointer
      redraw();
    }, { passive: false });
  }

  /** The current view as an image. */
  snapshot(type = "image/webp", quality = 0.92) {
    // drawn in the same task: the frame is not kept between two (keeping it costs a copy of every frame shown)
    this.engine?.render();
    return new Promise(resolve => this.canvas.toBlob(resolve, type, quality));
  }
}

if (!customElements.get("skin-viewer")) customElements.define("skin-viewer", SkinViewer);

export { SkinViewer };
