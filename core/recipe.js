/**
 * Runs a paint recipe: the engine's port of the game's composite material mutators.
 *
 * A recipe (produced by the pipeline from the paint's .vcompmat, see docs/data-format.md)
 * has named containers of values and an ordered list of mutators. Running it for one item
 * (weapon model + paint seed + wear) gives:
 *
 *   - passes:   the textures to generate, each with the full set of shader values
 *               (one "color" pass writing g_tColor, one "roughness" pass writing g_tMetalness)
 *   - material: the weapon's final render values (normal map override, pearlescence...)
 *
 * Nothing here touches the GPU: the renderer turns each pass into one draw call.
 */

import { UniformRandomStream } from "./random.js";

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/**
 * @param {object} recipe  paint recipe (paint JSON "recipe" field)
 * @param {object} model   weapon model: { target: {...values}, attributes: { composite_inputs: {...values} },
 *                         targetAttributes: { name: number } }
 * @param {object} item    { seed: number, wear: number }
 * @returns {{ passes: Array<{target: string, resolution: number, values: object}>, material: object, rolled: object }}
 */
export function runRecipe(recipe, model, { seed, wear }) {
  const containers = {};
  for (const [alias, def] of Object.entries(recipe.containers)) {
    if (def.kind === "values") containers[alias] = { values: clone(def.values), bounds: def.bounds || {} };
    else if (def.kind === "target") containers[alias] = { values: clone(model.target), bounds: {} };
    else if (def.kind === "target_attribute") containers[alias] = { values: clone(model.attributes?.[def.attribute] ?? {}), bounds: {} };
    else if (def.kind === "target_attribute_value") {
      // one value read from an attribute of the target material (gloves: "left", "seed_offset")
      const value = model.targetAttributes?.[def.attribute];
      containers[alias] = { values: value === undefined ? {} : { [def.attribute]: value }, bounds: {} };
    }
    else throw new Error(`unknown container kind ${def.kind}`);
  }
  if (containers.econ_instance) {
    containers.econ_instance.values.g_nRandomSeed = seed;
    containers.econ_instance.values.g_nRandomSeedAlt = seed;  // gloves with seed_offset (assumption)
    containers.econ_instance.values.g_flWearAmount = wear;
  }

  const state = { containers, passes: [], material: {}, rolled: {} };
  run(recipe.mutators, state);
  return { passes: state.passes, material: state.material, rolled: state.rolled };
}

function run(mutators, state) {
  for (const m of mutators) {
    if (!conditionsHold(m.if, state.containers)) continue;
    switch (m.op) {
      case "group":
        run(m.mutators, state);
        break;
      case "roll":
        roll(m, state);
        break;
      case "init":
        state.material = clone(source(state.containers, m.from).values);
        break;
      case "generate": {
        const values = clone(source(state.containers, m.from).values);
        for (const step of m.steps) {
          if (conditionsHold(step.if, state.containers)) applyStep(step, values, state.containers);
        }
        state.passes.push({ target: m.target, resolution: m.resolution, values });
        state.material[m.target] = { generated: state.passes.length - 1 };
        break;
      }
      default:
        applyStep(m, state.material, state.containers);
    }
  }
}

/** copyKeys / copy / set, writing into `values` (a texture being generated, or the final material). */
function applyStep(step, values, containers) {
  switch (step.op) {
    case "copyKeys":
      Object.assign(values, clone(source(containers, step.from).values));
      break;
    case "copy": {
      const v = source(containers, step.from).values[step.property];
      if (v === undefined || v === null) break;
      // "alias.name" writes into a container (gloves: the left hand's pattern offset)
      const [alias, name] = step.to.includes(".") ? step.to.split(".") : [null, step.to];
      (alias ? source(containers, alias).values : values)[name] = clone(v);
      break;
    }
    case "set":
      values[step.name] = clone(step.value);
      break;
    default:
      throw new Error(`unsupported mutator ${step.op}`);
  }
}

/**
 * Draws the listed variables from the seed, in order, as the game does. Each component
 * consumes one draw. A variable without bounds still consumes its draws but keeps its value:
 * the list is fixed for all paints, so skipping draws would shift every later value.
 */
function roll(m, state) {
  const [seedContainer, seedVar] = m.seed.split(".");
  const rng = new UniformRandomStream(source(state.containers, seedContainer).values[seedVar] | 0);
  for (const path of m.vars) {
    const [alias, name, swizzle = "x"] = path.split(".");
    const container = state.containers[alias];
    const bounds = container?.bounds[name];
    if (!bounds) {
      for (let i = 0; i < swizzle.length; i++) rng.nextInt();
      continue;
    }
    const drawn = [];
    for (let i = 0; i < swizzle.length; i++) drawn.push(rng.nextFloat(bounds.min[i], bounds.max[i]));
    state.rolled[name] = swizzle.length === 1 ? drawn[0] : drawn;
    container.values[name] = swizzle.length === 1 ? drawn[0] : padTo(container.values[name], drawn);
  }
}

function padTo(previous, drawn) {
  const out = Array.isArray(previous) ? previous.slice() : [];
  drawn.forEach((v, i) => { out[i] = v; });
  return out;
}

function source(containers, alias) {
  const c = containers[alias];
  if (!c) throw new Error(`recipe refers to unknown container "${alias}"`);
  return c;
}

function conditionsHold(conditions, containers) {
  if (!conditions) return true;
  return conditions.every(c => {
    const value = containers[c.container]?.values[c.var];
    const test = "equals" in c ? sameValue(value, c.equals) : value !== undefined && value !== null;
    return c.not ? !test : test;  // "not": the game's m_bPassWhenTrue = false
  });
}

/** The game compares as text: true matches "true" or "1", numbers compare numerically. */
function sameValue(value, expected) {
  if (value === undefined || value === null) return false;
  const text = String(expected).toLowerCase();
  if (typeof value === "boolean") return value ? text === "true" || text === "1" : text === "false" || text === "0";
  if (typeof value === "number") return Number(text === "true" ? 1 : text === "false" ? 0 : text) === value;
  return String(value).toLowerCase() === text;
}
