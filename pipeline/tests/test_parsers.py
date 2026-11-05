"""Tests of the pipeline's parsers and shader converter, on hand-written inputs (no game data).

    python3 -m unittest discover -s pipeline/tests
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from skin_pipeline import keyvalues, kv3, shaders  # noqa: E402

KV3_TEXT = """<!-- kv3 encoding:text:version{e21c7f3c-8a33-41c5-9977-a76d3a32aa0d} format:generic:version{7412167c} -->
{
	_class = "CCompositeMaterialEditorDoc"
	m_nVersion = 1
	// a comment
	m_vec = [ 1, 2.5, -3, ]
	m_flag = true
	m_res = resource_name:"materials/a.vmat"
	m_blob = #[ 01 ff ]
	m_text = \"\"\"
line one
line two\"\"\"
	m_nested = { m_strName = "g_vColor0" m_cValueColor4 = [ 118, 88, 79 ] }
}
"""

KEYVALUES_TEXT = """
"items_game"
{
	"paint_kits"
	{
		"44" { "name" "aq_oiled" "style" "8" }
	}
	"paint_kits"
	{
		"45" { "name" "other" }  // repeated block: merged
	}
	"value" "first"
	"value" "second"
	"platform" "pc" [$WIN32]
}
"""

VULKAN_SHADER = """// Source 2 Viewer - SPIR-V reflection
// Static combos: S_PAINT_STYLE=7

#version 460

vec4 _2;

struct _1888
{
    int bRoughnessMode;
    vec3 g_vColor0;
    vec4 g_vArray[2];
};

layout(set = 1) uniform _1888 _Globals_;

layout(set = 1, binding = 30) uniform texture2D g_tPattern;
layout(set = 1, binding = 23) uniform sampler g_sTrilinearClamp;
layout(set = 1, binding = 22) uniform sampler g_sTrilinearWrap;
layout(set = 1, binding = 31) uniform texture2D g_tMasks;

layout(location = 1) in vec4 input_1;
layout(location = 0) out vec4 output_0;

void main()
{
    vec4 a = texture(sampler2D(g_tPattern, g_sTrilinearClamp), input_1.zw);
    vec4 b = texture(sampler2D(g_tPattern, g_sTrilinearWrap), input_1.xy);
    vec4 m = texture(sampler2D(g_tMasks, g_sTrilinearClamp), input_1.xy);
    output_0 = vec4(saturate(a.xyz * _Globals_.g_vColor0) + b.xyz * m.x, float(_Globals_.bRoughnessMode));
}
"""


class KV3Test(unittest.TestCase):
    def test_values(self):
        doc = kv3.loads(KV3_TEXT)
        self.assertEqual(doc["_class"], "CCompositeMaterialEditorDoc")
        self.assertEqual(doc["m_vec"], [1, 2.5, -3])
        self.assertIs(doc["m_flag"], True)
        self.assertEqual(doc["m_res"], "materials/a.vmat")  # the resource_name: flag is dropped
        self.assertEqual(doc["m_blob"], b"\x01\xff")
        self.assertEqual(doc["m_text"], "line one\nline two")
        self.assertEqual(doc["m_nested"]["m_cValueColor4"], [118, 88, 79])


class KeyValuesTest(unittest.TestCase):
    def test_merge_and_conditionals(self):
        doc = keyvalues.loads(KEYVALUES_TEXT)["items_game"]
        self.assertEqual(set(doc["paint_kits"]), {"44", "45"})
        self.assertEqual(doc["paint_kits"]["44"]["style"], "8")
        self.assertEqual(doc["value"], "second")
        self.assertEqual(doc["platform"], "pc")


class ShaderConvertTest(unittest.TestCase):
    def setUp(self):
        self.glsl, self.meta = shaders.convert(VULKAN_SHADER)

    def test_header_and_uniforms(self):
        self.assertTrue(self.glsl.startswith("#version 300 es\n"))
        self.assertIn("#define saturate(x)", self.glsl)
        self.assertIn("uniform vec3 g_vColor0;", self.glsl)
        self.assertIn("uniform vec4 g_vArray[2];", self.glsl)
        self.assertNotIn("_Globals_", self.glsl)
        self.assertNotIn("struct _1888", self.glsl)
        self.assertNotIn("layout(location = 1) in", self.glsl)
        self.assertIn("layout(location = 0) out vec4 output_0;", self.glsl)

    def test_textures_split_by_sampler(self):
        bindings = {b["uniform"]: (b["texture"], b["sampler"]) for b in self.meta["textures"]}
        self.assertEqual(bindings["g_tPattern__g_sTrilinearClamp"], ("g_tPattern", "g_sTrilinearClamp"))
        self.assertEqual(bindings["g_tPattern__g_sTrilinearWrap"], ("g_tPattern", "g_sTrilinearWrap"))
        self.assertEqual(bindings["g_tMasks"], ("g_tMasks", "g_sTrilinearClamp"))
        self.assertIn("texture(g_tMasks, input_1.xy)", self.glsl)
        self.assertNotIn("sampler2D(", self.glsl.split("void main")[1])

    def test_combo_ids(self):
        combos = shaders.parse_combo_list("S_PAINT_STYLE 0..8\nS_OVERRIDE_NORMAL 0..1\ndynamic combos: 0\n")
        self.assertEqual(combos, [{"name": "S_PAINT_STYLE", "min": 0, "max": 8}, {"name": "S_OVERRIDE_NORMAL", "min": 0, "max": 1}])
        self.assertEqual(shaders.static_combo_id(combos, {"S_PAINT_STYLE": 7, "S_OVERRIDE_NORMAL": 1}), 7 + 9)

    def test_parameter_defaults(self):
        vfx = """
	float g_flPaintRoughness < Default(0.6); UiType(Slider); >;
	float g_flPaintRoughness < Default(0.2); UiType(Slider); >;
	float3 g_vColor1 < Default3(0.59, 0.59, 0.59); UiType(Color); >;
	bool g_bFlag < UiType(CheckBox); >;
	Texture2D g_tColor < Channel(RGBA, None(TextureColor1), Srgb); SrgbRead(true); >;
	Texture2D g_tMasks < Channel(RGB, None(TextureMasks1), Linear); SrgbRead(false); >;
"""
        defaults, srgb = shaders.parse_parameters(vfx)
        self.assertEqual(defaults["g_flPaintRoughness"], 0.6)  # first declaration wins
        self.assertEqual(defaults["g_vColor1"], [0.59, 0.59, 0.59])
        self.assertEqual(defaults["g_bFlag"], 0.0)
        self.assertEqual(srgb, ["g_tColor"])


if __name__ == "__main__":
    unittest.main()
