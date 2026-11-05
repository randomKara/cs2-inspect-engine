// shaderdump: decompiles chosen static combos of a compiled Source 2 shader (.vcs) to GLSL.
//
//   shaderdump list <program.vcs>
//       Prints the static combos of the program with their value ranges.
//
//   shaderdump all <program.vcs> <output-dir>
//       Decompiles every static combo compiled in the program to <output-dir>/<combo id>.glsl.
//
//   shaderdump dump <program.vcs> <requests.json> <output-dir>
//       requests.json is a list of { "name": "...", "values": { "S_PAINT_STYLE": 7, ... } }.
//       Combos missing from "values" take their minimum value. Writes <name>.glsl for each
//       request (the first dynamic combo, decompiled with SPIRV-Cross through ValveResourceFormat).
//
// The output is derived from Valve's shaders: keep it local, never commit it.

using System.Text.Json;
using ValveResourceFormat.CompiledShader;

if (args.Length < 2)
{
    Console.Error.WriteLine("usage: shaderdump list <program.vcs> | all <program.vcs> <output-dir> | dump <program.vcs> <requests.json> <output-dir>");
    return 2;
}

using var program = new VfxProgramData();
program.Read(args[1]);
var combos = program.StaticComboArray;

if (args[0] == "list")
{
    foreach (var combo in combos)
    {
        Console.WriteLine($"{combo.Name} {combo.RangeMin}..{combo.RangeMax}");
    }
    Console.WriteLine($"dynamic combos: {program.DynamicComboArray.Length}");
    return 0;
}

if (args[0] == "all" && args.Length >= 3)
{
    Directory.CreateDirectory(args[2]);
    var failed = 0;
    foreach (var id in program.StaticComboEntries.Keys)
    {
        var combo = program.GetStaticCombo(id);
        var code = combo.ShaderFiles.Length > 0 ? DecompileGlsl(combo.ShaderFiles[combo.GetDynamicComboIndex(0)]) : "";
        if (code.Length == 0)
        {
            failed++;
            continue;
        }
        File.WriteAllText(Path.Combine(args[2], $"{id}.glsl"), code);
    }
    Console.WriteLine($"{program.StaticComboEntries.Count} static combos, {failed} failed");
    return failed == 0 ? 0 : 1;
}

if (args[0] != "dump" || args.Length < 4)
{
    Console.Error.WriteLine("usage: shaderdump dump <program.vcs> <requests.json> <output-dir>");
    return 2;
}

var requests = JsonSerializer.Deserialize<List<Request>>(File.ReadAllText(args[2]))
    ?? throw new InvalidDataException("requests.json is empty");
Directory.CreateDirectory(args[3]);
var failures = 0;

foreach (var request in requests)
{
    var state = combos.Select(c => request.values.TryGetValue(c.Name, out var v) ? v : c.RangeMin).ToArray();
    var unknown = request.values.Keys.Except(combos.Select(c => c.Name)).ToList();
    if (unknown.Count > 0)
    {
        Console.Error.WriteLine($"{request.name}: unknown combos {string.Join(", ", unknown)}");
        failures++;
        continue;
    }

    var id = StaticComboId(combos, state);
    if (!program.StaticComboEntries.ContainsKey(id))
    {
        Console.Error.WriteLine($"{request.name}: combo {id} is not compiled in this shader");
        failures++;
        continue;
    }

    var staticCombo = program.GetStaticCombo(id);
    var file = staticCombo.ShaderFiles[staticCombo.GetDynamicComboIndex(0)];
    var code = DecompileGlsl(file);
    if (code.Length == 0)
    {
        Console.Error.WriteLine($"{request.name}: decompilation failed");
        failures++;
        continue;
    }

    File.WriteAllText(Path.Combine(args[3], request.name + ".glsl"), code);
    Console.WriteLine($"{request.name}: static combo {id}, {code.Length} chars");
}

return failures == 0 ? 0 : 1;

// GLSL is forced: the default decompiler output may be HLSL, which the WebGL converter cannot read.
static string DecompileGlsl(VfxShaderFile? file)
{
    if (file is not VfxShaderFileVulkan vulkan)
    {
        return "";
    }
    return ShaderSpirvReflection.ReflectSpirv(vulkan, Vortice.SpirvCross.Backend.GLSL, out var code) ? code : "";
}

// Static combo id: mixed-radix number, the first combo varies fastest.
static long StaticComboId(ValveResourceFormat.CompiledShader.VfxCombo[] combos, int[] state)
{
    long id = 0, stride = 1;
    for (var i = 0; i < combos.Length; i++)
    {
        id += (state[i] - combos[i].RangeMin) * stride;
        stride *= combos[i].RangeMax - combos[i].RangeMin + 1;
    }
    return id;
}

record Request(string name, Dictionary<string, int> values);
