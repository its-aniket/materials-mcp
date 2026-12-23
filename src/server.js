import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { describeMaterial, findMaterial, searchMaterials } from './materials.js';
import { generateRecipe } from './recipes.js';
import { createSources, TEXTURE_ID } from './sources.js';
import { describeTexture, findTexture, searchTextures, textureFiles } from './textures.js';

const name = z.string().trim().min(1).max(120).describe('Material name or unique part of a name.');
const query = z.string().trim().min(1).max(160).regex(/[\p{L}\p{N}]/u).describe('Material or surface keywords.');
const limit = z.number().int().min(1).max(50).optional().default(10).describe('Maximum records to return.');
const textureId = z.string().regex(TEXTURE_ID).describe('ambientCG asset ID, for example Metal050A.');
const annotations = { readOnlyHint: true, openWorldHint: true };

class ToolError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

function result(data, error = false) {
  const text = JSON.stringify(data, null, 2);
  return {
    ...(error ? { isError: true } : {}),
    content: [{ type: 'text', text }],
    structuredContent: JSON.parse(text),
  };
}

function register(server, tool, description, inputSchema, handler) {
  server.registerTool(tool, { description, inputSchema, annotations }, async (input) => {
    try {
      return result(await handler(input));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The request failed.';
      return result({ error: message, ...(error instanceof ToolError ? error.details : {}) }, true);
    }
  });
}

async function resolveMaterial(sources, name) {
  const { data, header } = await sources.materials();
  const { material, ambiguous, closeNames } = findMaterial(data, name);
  if (!material) {
    const message = ambiguous ? `Material name "${name}" is ambiguous.` : `No material matched "${name}".`;
    throw new ToolError(message, { closeNames });
  }
  return { material, license: header.license };
}

function baseTextureQuery(name) {
  const qualifier = /\([^()]*\)/;
  while (qualifier.test(name)) name = name.replace(qualifier, ' ');
  return name.trim().replace(/\s+(?:[IVXLCDM]+|\p{N}+)$/u, '').replace(/\s+/g, ' ');
}

async function recipe(sources, input) {
  const { material, license } = await resolveMaterial(sources, input.name);
  const requestedQuery = input.textureQuery ?? baseTextureQuery(material.name);
  const [search, selection] = await Promise.allSettled([
    searchTextures(sources, requestedQuery, 3, { fallback: input.textureQuery !== undefined }),
    input.textureId ? findTexture(sources, input.textureId) : null,
  ]);

  const warnings = [];
  if (search.status === 'rejected') {
    warnings.push(`Texture suggestions unavailable. ${search.reason.message}`);
  } else if (!search.value.textures.length) {
    warnings.push('No matching texture found. Pass textureQuery to search for a different surface.');
  }
  let selectedTexture;
  let fileSet;
  if (selection.status === 'rejected') {
    warnings.push(`Selected texture unavailable. ${selection.reason.message}`);
  } else if (selection.value) {
    selectedTexture = describeTexture(selection.value);
    fileSet = textureFiles(selection.value);
    if (!fileSet) warnings.push('The selected texture has no supported JPG or PNG archive for map code.');
    else if (!Object.keys(fileSet.files).length) warnings.push('The selected texture lists no supported maps for map code.');
  } else if (input.textureId) {
    warnings.push(`No ambientCG material texture matched "${input.textureId}".`);
  }

  return {
    material: describeMaterial(material, license),
    target: input.target,
    textureQueryRequested: requestedQuery,
    textureQueryUsed: search.value?.queryUsed ?? null,
    textureSuggestions: search.value?.textures ?? [],
    selectedTexture,
    codeDownload: Object.keys(fileSet?.files ?? {}).length ? fileSet.download : undefined,
    code: generateRecipe(material, input.target, fileSet?.files),
    warnings,
  };
}

export function createServer(options = {}) {
  const sources = createSources(options);
  const server = new McpServer({ name: 'materials-mcp', version: '0.1.0' });
  server.server.onerror = (error) => console.error('materials-mcp MCP error.', error.message);

  register(server, 'search_materials',
    'Find physicallybased.info materials by name, tags, category, group, or description. Use this to find the name for get_material or material_recipe. Omit query to list materials.',
    {
      query: query.optional(),
      category: z.string().trim().min(1).max(40).optional().describe('Exact category, ignoring case.'),
      limit,
    },
    async (input) => {
      const { data } = await sources.materials();
      return { colorSpace: 'srgb-linear', materials: searchMaterials(data, input) };
    });

  register(server, 'get_material',
    'Get published PBR and physical values, units, and references for one physicallybased.info material. Use an exact name or a unique partial name.',
    { name },
    async (input) => {
      const { material, license } = await resolveMaterial(sources, input.name);
      return describeMaterial(material, license);
    });

  register(server, 'search_textures',
    'Find CC0 ambientCG material texture sets by keywords. If the full query yields no results, retry shorter queries that retain a material or surface term. Reports the query used. Use an asset ID with get_texture or material_recipe.',
    { query, limit },
    async (input) => searchTextures(sources, input.query, input.limit));

  register(server, 'get_texture',
    'Get one ambientCG material texture set by ID, including available maps and direct download URLs with resolutions and byte sizes.',
    { id: textureId },
    async ({ id }) => {
      const texture = await findTexture(sources, id);
      if (!texture) throw new ToolError(`No ambientCG material texture matched "${id}".`);
      return describeTexture(texture);
    });

  register(server, 'material_recipe',
    'Build a Blender Principled BSDF or three.js MeshPhysicalMaterial recipe from published PBR values. Searches the base material name for up to three ambientCG texture suggestions. Pass textureQuery to search for another surface, or textureId to wire the selected asset into the code.',
    { name, target: z.enum(['blender', 'threejs']), textureQuery: query.optional(), textureId: textureId.optional() },
    async (input) => recipe(sources, input));

  return server;
}
