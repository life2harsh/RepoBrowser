import { loadTree, loadFiles, isCodeFile, repoParams } from "@/lib/github.js";
import { buildImportGraph } from "@/lib/deps.js";
import { sharedCache } from "@/lib/cache.js";
import { jsonError } from "@/lib/llm.js";

const cache = sharedCache("graphs", { max: 50, ttl: 24 * 60 * 60 * 1000 });
const MAX_FILES = 600;
const MAX_CONFIGS = 50;
const CONFIG_FILE = /(^|\/)[jt]sconfig[\w.-]*\.json$/;

export async function POST(req) {
  try {
    const { owner, repo, sha } = repoParams(await req.json());
    const graph = await cache.wrap(`${owner}/${repo}@${sha}`, async () => {
      const { files } = await loadTree(owner, repo, sha);
      const code = files.filter((f) => isCodeFile(f.path) && f.size < 200000).map((f) => f.path);
      const hasGoMod = files.some((f) => f.path === "go.mod");
      // Shallowest first, so root and shared base configs are kept when a repo has many.
      const configPaths = files
        .map((f) => f.path)
        .filter((p) => CONFIG_FILE.test(p))
        .sort((a, b) => a.split("/").length - b.split("/").length)
        .slice(0, MAX_CONFIGS);
      const contents = await loadFiles(
        owner,
        repo,
        sha,
        [...code.slice(0, MAX_FILES), ...(hasGoMod ? ["go.mod"] : []), ...configPaths],
        16,
      );

      const goMod = contents.get("go.mod");
      contents.delete("go.mod");
      const configs = new Map();
      for (const path of configPaths) {
        if (contents.has(path)) configs.set(path, contents.get(path));
        contents.delete(path);
      }
      const { nodes, edges } = buildImportGraph(contents, goMod?.match(/^module\s+(\S+)/m)?.[1], configs);

      return {
        nodes,
        edges,
        analyzedFiles: contents.size,
        totalCodeFiles: code.length,
      };
    });
    return Response.json(graph);
  } catch (error) {
    console.error("POST /api/graph:", error);
    return jsonError(error.message, error.status || 500);
  }
}
