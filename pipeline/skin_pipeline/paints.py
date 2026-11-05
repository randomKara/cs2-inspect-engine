"""Turns a paint's composite material (.vcompmat) into the engine's paint recipe.

A .vcompmat tells the game how to build the painted weapon: named *containers* of values
(the paint's own material, the item's seed and wear, the weapon's composite inputs...) and
a list of *mutators* that copy values between them, roll the seed, and generate the
painted textures. The recipe keeps that structure, with values normalised to JSON:

    {
      "containers": {
        "paint":         {"kind": "values", "values": {...}},   # the paint's .vmat
        "econ_instance": {"kind": "values", "values": {...}, "bounds": {...}},
        "target":        {"kind": "target"},                    # filled by the engine
        ...
      },
      "mutators": [ {"op": "roll", ...}, {"op": "generate", ...}, ... ]
    }

The engine (core/recipe.js) runs the mutators for a given weapon, seed and wear. See
docs/data-format.md for every field.
"""

import os

from . import kv3

# How the engine fills the containers that come from the weapon rather than the paint.
_DYNAMIC_SOURCES = {
    "CONTAINER_SOURCE_TYPE_TARGET_MATERIAL": "target",
    "CONTAINER_SOURCE_TYPE_TARGET_INSTANCE_MATERIAL": "target",
    "CONTAINER_SOURCE_TYPE_MATERIAL_FROM_TARGET_ATTR": "target_attribute",
}


def _loose_value(var):
    """Value of a loose variable, normalised. Colors become 0..1 floats (gamma space, like .vmat colors)."""
    kind = var.get("m_nVariableType", "")
    if kind == "LOOSE_VARIABLE_TYPE_RESOURCE_TEXTURE":
        path = var.get("m_strTextureRuntimeResourcePath", "")
        return {"texture": path} if path else None
    if kind == "LOOSE_VARIABLE_TYPE_COLOR4":
        rgb = var.get("m_cValueColor4", [255, 255, 255])
        return [round(c / 255, 6) for c in rgb[:3]] + [1.0]
    if kind == "LOOSE_VARIABLE_TYPE_BOOLEAN":
        return bool(var.get("m_bValueBoolean", False))
    if kind.startswith("LOOSE_VARIABLE_TYPE_INTEGER"):
        return var.get("m_nValueIntX", 0)
    if kind.startswith("LOOSE_VARIABLE_TYPE_FLOAT"):
        count = int(kind[-1])
        comps = [var.get(f"m_flValueFloat{c}", 0.0) for c in "XYZW"[:count]]
        return comps[0] if count == 1 else comps
    if kind == "LOOSE_VARIABLE_TYPE_STRING":
        return var.get("m_strValue", "")
    return None


def _loose_bounds(var):
    if not var.get("m_bHasFloatBounds"):
        return None
    count = int(var["m_nVariableType"][-1])
    lo = [var.get(f"m_flValueFloat{c}_Min", 0.0) for c in "XYZW"[:count]]
    hi = [var.get(f"m_flValueFloat{c}_Max", 0.0) for c in "XYZW"[:count]]
    return {"min": lo, "max": hi}


def _condition(c):
    kind = c["m_nMutatorCondition"]
    cond = {
        "container": c["m_strMutatorConditionContainerName"],
        "var": c["m_strMutatorConditionContainerVarName"],
    }
    if kind == "COMP_MAT_MUTATOR_CONDITION_INPUT_CONTAINER_VALUE_EQUALS":
        cond["equals"] = c.get("m_strMutatorConditionContainerVarValue", "")
    elif kind != "COMP_MAT_MUTATOR_CONDITION_INPUT_CONTAINER_VALUE_EXISTS":
        raise ValueError(f"unsupported condition {kind}")
    if c.get("m_bPassWhenTrue") is False:  # the condition passes when the test fails
        cond["not"] = True
    return cond


def _mutator(m):
    kind = m["m_nMutatorCommandType"]
    out = {}
    if kind == "COMP_MAT_PROPERTY_MUTATOR_RANDOM_ROLL_INPUT_VARIABLES":
        out = {"op": "roll", "seed": m["m_strRandomRollInputVars_SeedInputVar"],
               "vars": list(m["m_vecRandomRollInputVars_InputVarsToRoll"])}
    elif kind == "COMP_MAT_PROPERTY_MUTATOR_CONDITIONAL_MUTATORS":
        out = {"op": "group", "mutators": [_mutator(x) for x in m.get("m_vecConditionalMutators", [])]}
    elif kind == "COMP_MAT_PROPERTY_MUTATOR_INIT":
        out = {"op": "init", "from": m["m_strInitWith_Container"]}
    elif kind == "COMP_MAT_PROPERTY_MUTATOR_GENERATE_TEXTURE":
        out = {"op": "generate", "target": m["m_strGenerateTexture_TargetParam"],
               "from": m["m_strGenerateTexture_InitialContainer"],
               "resolution": m.get("m_nResolution", 2048),
               "steps": [_mutator(x) for x in m.get("m_vecTexGenInstructions", [])]}
    elif kind == "COMP_MAT_PROPERTY_MUTATOR_COPY_MATCHING_KEYS":
        out = {"op": "copyKeys", "from": m["m_strCopyMatchingKeys_InputContainerSrc"]}
    elif kind == "COMP_MAT_PROPERTY_MUTATOR_COPY_PROPERTY":
        out = {"op": "copy", "from": m["m_strCopyProperty_InputContainerSrc"],
               "property": m["m_strCopyProperty_InputContainerProperty"],
               "to": m["m_strCopyProperty_TargetProperty"]}
    elif kind == "COMP_MAT_PROPERTY_MUTATOR_SET_VALUE":
        var = m["m_nSetValue_Value"]
        out = {"op": "set", "name": var["m_strName"], "value": _loose_value(var)}
    else:
        raise ValueError(f"unsupported mutator {kind}")
    if m.get("m_vecConditions"):
        out["if"] = [_condition(c) for c in m["m_vecConditions"]]
    return out


class PaintReader:
    """Reads composite materials from a directory of decompiled .vcompmat files.

    material: callable returning the compiled Material of a .vmat resource name.
    """

    def __init__(self, raw_dir, material):
        self.raw_dir = raw_dir
        self.material = material

    def _path(self, resource):
        return os.path.join(self.raw_dir, resource.replace("\\", "/"))

    def _procedure(self, vcompmat):
        doc = kv3.load(self._path(vcompmat))
        procedures = doc["m_Points"][0]["m_vecCompositeMaterialAssemblyProcedures"]
        if len(procedures) != 1:
            raise ValueError(f"{vcompmat}: {len(procedures)} assembly procedures, expected 1")
        return procedures[0]

    def _merged(self, vcompmat):
        """Containers, mutators and match filters of a composite material, with its includes merged in.

        An include comes first; the including file then adds loose variables to containers
        of the same alias, replaces their specific material, and appends its own mutators.
        """
        proc = self._procedure(vcompmat)
        containers, mutators, filters = {}, [], []
        for include in proc.get("m_vecCompMatIncludes", []):
            inc_containers, inc_mutators, inc_filters = self._merged(include)
            containers.update(inc_containers)
            mutators += inc_mutators
            filters += inc_filters
        for f in proc.get("m_vecMatchFilters", []):
            if f["m_nCompositeMaterialMatchFilterType"] != "MATCH_FILTER_MATERIAL_ATTRIBUTE_EXISTS":
                raise ValueError(f"{vcompmat}: unsupported match filter {f['m_nCompositeMaterialMatchFilterType']}")
            entry = {"attribute": f["m_strMatchFilter"]}
            if f.get("m_bPassWhenTrue") is False:
                entry["not"] = True
            filters.append(entry)
        for c in proc.get("m_vecCompositeInputContainers", []):
            alias = c["m_strAlias"]
            merged = dict(containers.get(alias, {}))
            loose = {v["m_strName"]: v for v in merged.get("m_vecLooseVariables", [])}
            loose.update({v["m_strName"]: v for v in c.get("m_vecLooseVariables", [])})
            merged.update(c)
            merged["m_vecLooseVariables"] = list(loose.values())
            containers[alias] = merged
        mutators += proc.get("m_vecPropertyMutators", [])
        return containers, mutators, filters

    def specific_materials(self, vcompmat):
        """The .vmat files a composite material reads (to load them in one batch)."""
        containers, _, _ = self._merged(vcompmat)
        out = [c["m_strSpecificContainerMaterial"] for c in containers.values()
               if c["m_nCompositeMaterialInputContainerSourceType"] == "CONTAINER_SOURCE_TYPE_SPECIFIC_MATERIAL"]
        out += [v["m_strResourceMaterial"] for c in containers.values() for v in c.get("m_vecLooseVariables", [])
                if v.get("m_nVariableType") == "LOOSE_VARIABLE_TYPE_RESOURCE_MATERIAL"]
        return out

    def recipe(self, vcompmat):
        containers, mutators, filters = self._merged(vcompmat)
        out = {}
        for alias, c in containers.items():
            source = c["m_nCompositeMaterialInputContainerSourceType"]
            if source in _DYNAMIC_SOURCES:
                entry = {"kind": _DYNAMIC_SOURCES[source]}
                if source == "CONTAINER_SOURCE_TYPE_MATERIAL_FROM_TARGET_ATTR":
                    entry["attribute"] = c["m_strAttrName"]
            elif source == "CONTAINER_SOURCE_TYPE_VARIABLE_FROM_TARGET_ATTR":
                # one value read from an attribute of the target material (e.g. gloves: "left")
                entry = {"kind": "target_attribute_value", "attribute": c["m_strAttrNameForVar"]}
            elif source == "CONTAINER_SOURCE_TYPE_SPECIFIC_MATERIAL":
                vmat = c["m_strSpecificContainerMaterial"]
                entry = {"kind": "values", "material": vmat, "values": self.material(vmat).values()}
            elif source == "CONTAINER_SOURCE_TYPE_LOOSE_VARIABLES":
                variables = c.get("m_vecLooseVariables", [])
                # A material variable brings all the values of that material (recent paints:
                # the paint's own .vmat is a variable of the "paint" container).
                materials = [v["m_strResourceMaterial"] for v in variables
                             if v.get("m_nVariableType") == "LOOSE_VARIABLE_TYPE_RESOURCE_MATERIAL"]
                values = {}
                for vmat in materials:
                    values.update(self.material(vmat).values())
                values.update({v["m_strName"]: _loose_value(v) for v in variables
                               if v.get("m_nVariableType") != "LOOSE_VARIABLE_TYPE_RESOURCE_MATERIAL"})
                entry = {"kind": "values", "values": values,
                         "bounds": {v["m_strName"]: b for v in variables if (b := _loose_bounds(v))}}
                if materials:
                    entry["material"] = materials[0]
            else:
                raise ValueError(f"{vcompmat}: unsupported container source {source}")
            out[alias] = entry
        # Which parts of the model the paint applies to: every filter must pass (an attribute of
        # the part's material exists, or with "not" does not exist; SSG 08 paints skip the scope).
        return {"containers": out, "mutators": [_mutator(m) for m in mutators], "applies": filters}
