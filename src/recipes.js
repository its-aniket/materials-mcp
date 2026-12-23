import { linearRgb } from './materials.js';

function codeString(value) {
  return JSON.stringify(value).replace(/[<\u2028\u2029]/g, (character) =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

function rgba(rgb) {
  return rgb && `(${rgb.join(', ')}, 1)`;
}

function blenderCode(material, files) {
  const lines = [
    'import bpy',
    '',
    `material = bpy.data.materials.new(name=${codeString(material.name)})`,
    'if material.node_tree is None:',
    '    material.use_nodes = True',
    'nodes = material.node_tree.nodes',
    'bsdf = next(node for node in nodes if node.type == "BSDF_PRINCIPLED")',
  ];

  const f82 = material.specularColor?.find(({ format }) => format.includes('F82'));
  const thickness = material.thinFilmThickness;
  const inputs = [
    ['Base Color', files.color ? undefined : rgba(linearRgb(material.color))],
    ['Metallic', files.metalness ? undefined : material.metalness],
    ['Roughness', files.roughness ? undefined : material.roughness, 'Surface-finish default.'],
    ['IOR', material.ior],
    ['Transmission Weight', material.transmission],
    ['Coat IOR', material.coatIor, "Coat Weight is the user's choice.", true],
    ['Thin Film Thickness', thickness?.[2] ?? thickness?.[0],
      thickness?.length === 2 ? 'Uses the reported minimum of the thickness range.' : undefined, true],
    ['Thin Film IOR', material.thinFilmIor, undefined, true],
    ['Diffuse Roughness', material.diffuseRoughness, undefined, true],
    ['Specular Tint', material.metalness === 1 ? rgba(linearRgb(f82?.color)) : undefined, undefined, true],
  ];
  for (const [input, value, comment, guard] of inputs) {
    if (value === undefined) continue;
    if (guard) lines.push(`if "${input}" in bsdf.inputs:`);
    lines.push(`${guard ? '    ' : ''}bsdf.inputs["${input}"].default_value = ${value}${comment ? `  # ${comment}` : ''}`);
  }

  if (Object.keys(files).length) {
    lines.push(
      '',
      '# Extract the texture archive beside the saved .blend file.',
      'links = material.node_tree.links',
      '',
      'def image_node(filename, color_space):',
      '    node = nodes.new("ShaderNodeTexImage")',
      '    path = bpy.path.abspath("//" + filename)',
      '    node.image = bpy.data.images.load(path, check_existing=True)',
      '    node.image.colorspace_settings.name = color_space',
      '    return node',
      '',
    );
    for (const [role, socket] of Object.entries({
      color: 'Base Color', roughness: 'Roughness', metalness: 'Metallic',
    })) {
      if (!files[role]) continue;
      const space = role === 'color' ? 'sRGB' : 'Non-Color';
      lines.push(
        `${role}_tex = image_node(${codeString(files[role])}, "${space}")`,
        `links.new(${role}_tex.outputs["Color"], bsdf.inputs["${socket}"])`,
      );
    }
    if (files.normal) {
      lines.push(
        `normal_tex = image_node(${codeString(files.normal)}, "Non-Color")`,
        'normal_map = nodes.new("ShaderNodeNormalMap")',
        'links.new(normal_tex.outputs["Color"], normal_map.inputs["Color"])',
        'links.new(normal_map.outputs["Normal"], bsdf.inputs["Normal"])',
      );
    }
    if (files.displacement) {
      lines.push(
        `height_tex = image_node(${codeString(files.displacement)}, "Non-Color")`,
        'displacement = nodes.new("ShaderNodeDisplacement")',
        'displacement.inputs["Scale"].default_value = 0.02  # Unmeasured placeholder. Tune for your scene.',
        'links.new(height_tex.outputs["Color"], displacement.inputs["Height"])',
        'output = next(node for node in nodes if node.type == "OUTPUT_MATERIAL")',
        'links.new(displacement.outputs["Displacement"], output.inputs["Displacement"])',
        '# Enable displacement in the material settings.',
      );
    }
  }
  lines.push('', '# Assign this material to a mesh in the Material Properties panel.');
  return lines.join('\n');
}

function threeCode(material, files) {
  const lines = [
    "import * as THREE from 'three';",
    '',
    'const material = new THREE.MeshPhysicalMaterial();',
    `material.name = ${codeString(material.name)};`,
  ];
  const color = linearRgb(material.color);
  const depth = material.transmissionDepth;
  const attenuationDistance = depth === undefined ? undefined : depth / 100;
  const baseColor = files.color || attenuationDistance !== undefined ? [1, 1, 1] : color;
  if (baseColor) {
    lines.push(`material.color.setRGB(${baseColor.join(', ')}, THREE.LinearSRGBColorSpace);`);
  }

  const ior = material.ior === undefined ? undefined : Math.min(2.333, Math.max(1, material.ior));
  const abbe = material.transmissionDispersion;
  const thickness = material.thinFilmThickness;
  const properties = [
    ['metalness', files.metalness ? 1 : material.metalness],
    ['roughness', files.roughness ? 1 : material.roughness, files.roughness ? undefined : 'Surface-finish default.'],
    ['ior', ior, ior !== material.ior ? `Clamped from ${material.ior} to the three.js IOR range.` : undefined],
    ['transmission', material.transmission],
    ['dispersion', abbe === undefined ? undefined : 20 / abbe],
    ['iridescence', thickness ? 1 : undefined],
    ['iridescenceIOR', material.thinFilmIor],
    ['attenuationDistance', attenuationDistance],
    ['thickness', attenuationDistance, 'Placeholder. Replace with the actual mesh thickness in metres.'],
  ];
  for (const [property, value, comment] of properties) {
    if (value !== undefined) lines.push(`material.${property} = ${value};${comment ? ` // ${comment}` : ''}`);
  }
  if (thickness) {
    const [minimum, maximum = minimum] = thickness;
    lines.push(
      "if ('iridescenceThicknessMinimum' in material) { // three.js r187 and later",
      `  material.iridescenceThicknessMinimum = ${minimum};`,
      `  material.iridescenceThicknessMaximum = ${maximum};`,
      '} else {',
      `  material.iridescenceThicknessRange = [${minimum}, ${maximum}];`,
      '}',
    );
  }
  if (depth !== undefined && color) {
    lines.push(`material.attenuationColor.setRGB(${color.join(', ')}, THREE.LinearSRGBColorSpace);`);
  }

  if (Object.keys(files).length) {
    lines.push(
      '',
      '// Extract the texture archive in the served textures directory and use a UV-mapped mesh.',
      'const textureDirectory = "./textures/";',
      'const loader = new THREE.TextureLoader();',
      'function loadTexture(filename, colorSpace) {',
      '  const texture = loader.load(textureDirectory + filename);',
      '  texture.colorSpace = colorSpace;',
      '  return texture;',
      '}',
    );
    for (const [role, property] of Object.entries({
      color: 'map',
      normal: 'normalMap',
      roughness: 'roughnessMap',
      metalness: 'metalnessMap',
      displacement: 'displacementMap',
    })) {
      if (!files[role]) continue;
      const space = role === 'color' ? 'SRGBColorSpace' : 'NoColorSpace';
      lines.push(`material.${property} = loadTexture(${codeString(files[role])}, THREE.${space});`);
    }
    if (files.displacement) {
      lines.push('material.displacementScale = 0.01; // Unmeasured placeholder. Tune for your scene and use a subdivided mesh.');
    }
  }
  return lines.join('\n');
}

export function generateRecipe(material, target, files = {}) {
  return target === 'blender' ? blenderCode(material, files) : threeCode(material, files);
}
