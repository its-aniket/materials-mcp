# materials-mcp

materials-mcp is a local, read-only MCP server for looking up PBR material values, finding CC0 texture sets, and generating Blender or three.js material code. It communicates over stdio and uses Node.js 18 or later.

## Install

Clone the repository, then install dependencies and run the offline tests. The project uses plain JavaScript ES modules and has no build step.

```sh
git clone https://github.com/its-aniket/materials-mcp.git
cd materials-mcp
npm ci
npm test
```

To start the server directly, run `node src/index.js`. It waits for MCP messages on stdin. The server needs internet access to look up data from the two upstream APIs. The tests use only local fixtures.

## Connect an MCP client

Replace `/absolute/path/materials-mcp/src/index.js` with the absolute path to your local entry file. If your client cannot find `node`, use the absolute path to your Node executable.

### Claude Code

```sh
claude mcp add --transport stdio materials-mcp -- node "/absolute/path/materials-mcp/src/index.js"
```

### Claude Desktop

Add the following entry to `mcpServers` in `claude_desktop_config.json`, then restart Claude Desktop.

```json
{
  "mcpServers": {
    "materials-mcp": {
      "command": "node",
      "args": ["/absolute/path/materials-mcp/src/index.js"]
    }
  }
}
```

### Codex

Add this block to `~/.codex/config.toml` and restart Codex.

```toml
[mcp_servers.materials-mcp]
command = "node"
args = ["/absolute/path/materials-mcp/src/index.js"]
```

In JSON and double-quoted TOML paths on Windows, escape backslashes or use forward slashes, for example `C:/Projects/materials-mcp/src/index.js`.

## Tools

| Tool | Inputs | Returns |
| --- | --- | --- |
| `search_materials` | `query?`, `category?`, `limit?` | Compact material records ranked by matching keywords, with name matches first. An empty argument object lists materials. |
| `get_material` | `name` | Published values in linear sRGB where applicable, units, references, and source URL. Accepts a unique partial name. |
| `search_textures` | `query`, `limit?` | ambientCG suggestions and the query that returned them. Shorter queries favor the last material or surface term and skip queries made up only of modifiers such as colours or finishes. |
| `get_texture` | `id` | Texture maps, asset page, licence, and every listed archive with its resolution, byte size, and download URL. |
| `material_recipe` | `name`, `target` (`blender` or `threejs`), `textureQuery?`, `textureId?` | Material values, up to three texture suggestions, and code. An explicit texture ID wires the asset's listed maps into the snippet. |

Search limits default to 10 and accept 1 through 50. Both searches accept `aluminium` and `aluminum`.

## Example

Ask your agent for a Blender recipe for brushed aluminium and have it call `material_recipe` with these arguments.

```json
{
  "name": "aluminium",
  "target": "blender",
  "textureQuery": "brushed aluminium"
}
```

Review the suggested textures, then call the tool again with the chosen `textureId`. Download and extract the archive identified by `codeDownload` to use the snippet as written. Blender loads files beside the saved project. The three.js example loads them from the served `./textures/` directory. Use a UV-mapped mesh. The snippets load the Color map as sRGB and the NormalGL, Roughness, Metalness, and Displacement maps as data.

## Data and licences

- [physicallybased.info](https://physicallybased.info/) publishes the material values and their references through the [materials API](https://api.physicallybased.info/v2/materials).
- [ambientCG](https://ambientcg.com/) publishes texture metadata and download links through the [assets API](https://ambientcg.com/api/v3/assets).

Both sources publish their data under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/). The server code uses the [MIT License](LICENSE). materials-mcp is unofficial and unaffiliated with either source.

## Limitations

- Published roughness is a surface-finish default. Texture matches are search suggestions and may depict a different finish or composition.
- A recipe searches only the base material name, with parenthetical qualifiers and trailing variant numbers removed. If it finds no textures, it returns an empty list and suggests passing `textureQuery` to search another surface. Explicit queries use the same fallback as `search_textures`.
- Code covers supported inputs of Blender 4.x and later Principled BSDF and three.js MeshPhysicalMaterial. Physical values such as density and subsurface radii remain available in the data. Choose the coat weight for your scene where applicable.
- When transmission depth is available, three.js uses the published colour for attenuation and starts with a white base colour. Replace the placeholder thickness, initially equal to the attenuation distance in metres, with the actual mesh thickness.
- Blender uses the published most common thin-film thickness when available, or the lower endpoint for a range without a typical value. three.js uses the published range in nanometres.
- Texture code supports the listed maps in JPG and PNG archives. It prefers 1K JPG when available. Displacement scales start at `0.02` in Blender and `0.01` in three.js. These are unmeasured placeholders to tune for the scene. The server returns download links without downloading assets.
- Both sources treat null optional fields as absent and log invalid records to stderr. A malformed response or a nonempty list with no valid records produces an error.
- Materials are cached in memory for 24 hours and ambientCG responses for one hour. If ambientCG is unavailable, a recipe still returns material values and code with a warning.
