# Cloth simulation (FeModel): research notes

Some items move in the game because a small cloth simulation drives some of their bones. The
first one that matters here is the Butane Buddy charm: its liquid swings after a move and settles,
because the `liquid_surface` bone the liquid shader reads (`$bone_upvector$liquid_surface`) is
a simulated node. These notes collect what is known, to build on later. Nothing here is game
code: only descriptions of data layouts and of what the game does.

## Where the data is

A model's `PHYS` block (dump it with `Source2Viewer-CLI -i pak01_dir.vpk -f <model>.vmdl_c -a`)
holds `m_pFeModel`, Source 2's "finite element" cloth model (`PhysFeModelDesc_t`). The parts that
drive a simulation:

| Field | Meaning |
|---|---|
| `m_CtrlName`, `m_CtrlHash` | the nodes' names: bones (`joint1`, `liquid_surface`) or extra cloth nodes (`$cloth_node_*`, `$cc*`, `$ha_*`) |
| `m_nNodeCount`, `m_nStaticNodes` | node count; the first `m_nStaticNodes` nodes are pinned (moved by the animation) |
| `m_nFirstPositionDrivenNode` | nodes from this index on are position-driven bones (follow the animation) |
| `m_NodeInvMasses` | 1 / mass per node (0: static) |
| `m_NodeIntegrator[]` | per node: `flPointDamping`, `flAnimationForceAttraction`, `flAnimationVertexAttraction`, `flGravity` (in/s²) |
| `m_Rods[]` | distance constraints: `nNode[2]`, `flMinDist`, `flMaxDist`, `flWeight0` (share of the correction taken by node 0), `flRelaxationFactor` |
| `m_Quads[]` | 4-node shape constraints (`vShape`, `flSlack`) |
| `m_Twists[]` | orientation: a node's frame turned towards another (`nNodeOrient`, `nNodeEnd`) |
| `m_HingeLimits[]` | angle limits |
| `m_DynKinLinks[]` | a dynamic node carried by a kinematic one (`m_nParent` → `m_nChild`) |
| `m_CtrlOffsets[]` | rest offsets of child nodes in their parent's frame |
| `m_NodeBases[]` | how a node's orientation is rebuilt from neighbours (`nNodeX0/X1/Y0/Y1`, `qAdjust`) |
| `m_nExtraIterations` | extra constraint iterations |
| `m_flDefaultGravityScale`, `m_flDefault*AirDrag`, `m_flMotionSmoothCDT`, ... | global settings |

## The Butane Buddy (`weapons/keychains/drboom/vmdl/kc_db_lighter.vmdl`)

19 nodes, 4 static (the ring), position-driven from node 17 (`joint3`, `joint2`).

- The liquid is a pendulum. Node 10 is `liquid_surface`: it has no gravity, animation force
  attraction 1.0 and mass 40, and is carried by `joint3` (node 17) through `m_DynKinLinks`.
  Node 11 is `$cloth_node_liquid_node_b`: it hangs at (0, 0, -1) in node 10's frame, so 1 inch
  below. Its mass is 1/25000, its gravity 180 in/s², and a rod of length 1 (min = max) ties it
  to node 10. Node 10 takes 0.1 % of the rod's correction (`flWeight0` 0.000999), node 11 the rest.
  A twist turns node 10's frame towards node 11, so the bone's up is the direction from node 11
  to node 10. That is world up at rest, and it tilts while the pendulum swings.
- The body (nodes 4 to 9, 12 to 16, gravity 360 in/s²) hangs from the ring through quads and
  hinge limits.
- All `flPointDamping` are 0. Air drags are 0 and `m_flMotionSmoothCDT` is 0.25.
  `m_nExtraIterations` is 10.
- The liquid shader then exaggerates the tilt and raises the agitation:
  `g_vTestGravityDir = -lerp((0,0,1), up, 1.25)`, and `g_flTestAgitation` rises with
  `1 - up.z`. This comes from the material's dynamic expressions.

## The solver

It lives in `game/bin/linuxsteamrt64/libvphysics2.so`, which has no symbols. Its strings name the
structures (`FeNodeIntegrator_t`, `FeSimdRodConstraint_t`, ...) and one debug line
(`"%.3f behind, %d nodes, FeModel %s bytes, %s"`). The client steps charm cloth through
`C_KeychainModule` (`libclient.so`), and pre-settles it at spawn (`"Cloth presettle %s ticks"`).

### What the disassembly shows (Ghidra 12.2, headless, libvphysics2.so of 2026-11-04)

The step function (`0x5a3a40`) runs these stages in order. Their names come from the profiler
scopes inside them:

1. `StepPreProcess` (`0x598010`): the air drags (velocity and quadratic; 0 for the charms), plus
   extra pre-iterations.
2. `Predict` (`0x598280`): Verlet integration. Static nodes take their animated position. For
   each dynamic link (`m_DynKinLinks`), the child is moved by the parent's motion this step,
   scaled by a weight; its previous position moves too, so its velocity is kept. Then each
   dynamic node gets `x' = x + (x - x_prev) * k - g_node * dt² * (0, 0, gravityScale)`, where
   `g_node` is the node's `flGravity`. `k` is `max(0, 1 - flPointDamping * instanceDamping * dt)`
   when an instance damping is set (instance + 0x80), else 1. Last, current and previous swap.
3. `Local Damp` (`0x598650`): pulls the previous positions towards the current ones, moved with
   the model's frame (`m_flLocalDrag1`, 0 for the charms: skipped).
4. `AddAnimationAttraction` (`0x5987e0`): `d = animated - x`, `a = min(1, vertexAttraction)`,
   `b = 2 * forceAttraction`, then `x += (a + b) d` and `x_prev += a (1 - a) d`. Both terms are
   rates times `dt` plus constants, read from per-group runtime records (60 bytes each, instance
   + 0x1f0) and scaled by vertex-map weights.
5. `Collide`, then `Relax` (`0x5991c0`): the constraint solvers, iterated: rods, quads, twists,
   hinge limits, tapered capsules... Each is a separate function (`0x379f90`, `0x37a5e0`,
   `0x37a870`, `0x37ac70`, `0x382510`, `0x3813b0`, `0x3823d0`, ...).
6. `Result` (`0x598d80`): the nodes' frames, written back to the bones.

### What the engine runs

`LiquidPendulum` (render/engine.js): the liquid pendulum only, in the view's frame. The bone moves
as if the item turned round the cloth's static nodes (the ring, `hold`), as the game moves it.
Each 1/64 s tick: Verlet with the node's gravity, then the rod (the node takes all of the
correction; `flWeight0` gives the bone 0.1 %). The damping (4.6/s on the node's velocity) is not
from the game's data. It was fitted to footage of the game's inspect view (2026-11-06, Butane Buddy
pattern 500, a quick sideways drag): the surface tilts, swings once or twice with a period of
about 0.5 s, and is level again after about a second. The model's pendulum gives a period of
2π√(1/180) = 0.47 s.

Filming the game: open the item with `steam <inspect link>` in the skin-cs2 container and record
display :7 with ffmpeg (`x11grab`, 60 fps) while xdotool drags. The cloth console variables
(`cloth_*`, `pred_cloth_*`) are hidden in a normal client.

Still unknown, set at runtime by the client (`C_KeychainModule`, libclient.so): the time step,
the instance damping and gravity scale, and how `m_NodeIntegrator` fills the runtime records.
