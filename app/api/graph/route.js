import { loadTree, loadFiles, isCodeFile, repoParams } from "@/lib/github.js";
import { buildImportGraph } from "@/lib/deps.js";
import { sharedCache } from "@/lib/cache.js";
import { jsonError } from "@/lib/llm.js";

const cache = sharedCache("graphs", { max: 50, ttl: 24 * 60 * 60 * 1000 });
const MAX_FILES = 600;

export async function POST(req) {
  try {
    const { owner, repo, sha } = repoParams(await req.json());
    const tree = await loadTree(owner, repo, sha);
    // A lazily listed tree grows, so key its graph by how much of it is known.
    const key = `${owner}/${repo}@${sha}${tree.complete ? "" : `#${tree.files.length}`}`;
    const graph = await cache.wrap(key, async () => {
      const { files } = tree;
      const code = files.filter((f) => isCodeFile(f.path) && f.size < 200000).map((f) => f.path);
      const hasGoMod = files.some((f) => f.path === "go.mod");
      const contents = await loadFiles(owner, repo, sha, [...code.slice(0, MAX_FILES), ...(hasGoMod ? ["go.mod"] : [])], 16);

      const goMod = contents.get("go.mod");
      contents.delete("go.mod");
      const { nodes, edges } = buildImportGraph(contents, goMod?.match(/^module\s+(\S+)/m)?.[1]);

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
