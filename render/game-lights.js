/**
 * The lights of the game's inspect view (maps/warehouse_vanity, default_ents.vents): for each kind of
 * item, the dynamic and stationary lights (light_barn, light_omni2) that reach its slot, seen from
 * its camera, as spherical Gaussians in camera space (x right, y up, z towards the viewer).
 * Irradiance at the slot = 2^brightness x range window x barn cone / distance^2, normalized so that
 * each rig's total is 1 (the engine's gain is fitted on CS2 captures, docs/rendering.md); the
 * six strongest are kept. Sharpness from each light's size seen from the item (capped at 600).
 * Slots and cameras: weapons item + cam_4, knives item8 + cam_melee, gloves item7 + cam_gloves,
 * display items (charms, stickers, cases...) item3 + cam_display_close, agents item3 +
 * cam_char_inspect_wide.
 */
export const GAME_RIGS = {
  weapon: [  // item:cam_4
    { axis: [0.177, 0.939, 0.294], light: [29.593, 29.593, 29.593, 600] },  // light_item_new8 31%
    { axis: [0.115, 0.938, 0.327], light: [18.542, 18.542, 18.542, 600] },  // light_item8 19%
    { axis: [0.101, 0.667, -0.738], light: [15.545, 15.545, 15.545, 600] },  // light_item 16%
    { axis: [0.199, 0.657, -0.727], light: [15.132, 15.132, 15.132, 600] },  // light_item_new 16%
    { axis: [0.013, 0.471, -0.882], light: [4.305, 4.305, 4.305, 600] },  // light_item_new7 5%
    { axis: [0.069, 0.225, -0.972], light: [3.366, 3.366, 3.366, 600] },  // light_item_new1 4%
  ],
  knife: [  // item8:cam_melee
    { axis: [0.196, 0.784, -0.588], light: [30.175, 30.175, 30.175, 600] },  // light_item_new8 32%
    { axis: [-0.122, 0.621, 0.774], light: [12.352, 12.352, 12.352, 265] },  // light_item8 29%
    { axis: [0.135, 0.809, -0.573], light: [21.419, 21.419, 21.419, 600] },  // light_item8 22%
    { axis: [0.101, 0.387, -0.917], light: [3.578, 3.578, 3.578, 600] },  // light_item 4%
    { axis: [0.172, 0.383, -0.907], light: [3.553, 3.553, 3.553, 600] },  // light_item_new 4%
    { axis: [0.350, 0.821, 0.451], light: [2.712, 2.712, 2.712, 600] },  // light_item_new_5 3%
  ],
  gloves: [  // item7:cam_gloves
    { axis: [0.097, 0.993, -0.064], light: [34.987, 34.987, 34.987, 600] },  // light_item 37%
    { axis: [0.266, 0.962, -0.057], light: [33.265, 33.265, 33.265, 600] },  // light_item_new 35%
    { axis: [0.008, 0.639, -0.769], light: [9.953, 9.953, 9.953, 600] },  // light_item_new7 10%
    { axis: [0.101, 0.272, -0.957], light: [8.348, 8.348, 8.348, 600] },  // light_item_new1 9%
    { axis: [0.985, 0.053, 0.166], light: [4.409, 4.064, 3.734, 600] },  // light_item1 4%
    { axis: [0.370, 0.593, 0.715], light: [2.269, 2.269, 2.269, 600] },  // light_item7 2%
  ],
  display: [  // item3:cam_display_close
    { axis: [0.464, 0.712, -0.526], light: [68.319, 68.319, 68.319, 523] },  // light_item_new3 82%
    { axis: [0.662, 0.732, 0.164], light: [10.072, 10.072, 10.072, 600] },  // light_item_new4 11%
    { axis: [0.338, 0.139, 0.931], light: [2.599, 2.599, 2.599, 281] },  // light_item3 6%
    { axis: [0.210, -0.325, 0.922], light: [0.093, 0.093, 0.093, 77] },  // light_item3 1%
    { axis: [0.895, 0.049, -0.443], light: [0.630, 0.428, 0.298, 600] },  // room 0%
    { axis: [0.010, 0.165, -0.986], light: [0.120, 0.120, 0.120, 600] },  // light_item_new 0%
  ],
  agent: [  // item3:cam_char_inspect_wide
    { axis: [0.437, 0.712, -0.549], light: [68.319, 68.319, 68.319, 523] },  // light_item_new3 82%
    { axis: [0.669, 0.732, 0.130], light: [10.072, 10.072, 10.072, 600] },  // light_item_new4 11%
    { axis: [0.385, 0.139, 0.913], light: [2.599, 2.599, 2.599, 281] },  // light_item3 6%
    { axis: [0.256, -0.325, 0.910], light: [0.093, 0.093, 0.093, 77] },  // light_item3 1%
    { axis: [0.872, 0.049, -0.488], light: [0.630, 0.428, 0.298, 600] },  // room 0%
    { axis: [-0.040, 0.165, -0.985], light: [0.120, 0.120, 0.120, 600] },  // light_item_new 0%
  ],
};
