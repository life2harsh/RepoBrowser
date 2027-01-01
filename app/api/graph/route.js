import { loadTree, loadFiles, isCodeFile, repoParams, analysisKey } from "@/lib/github.js";
import { buildImportGraph } from "@/lib/deps.js";
import { loadConfigs } from "@/lib/tsconfig.js";
import { selectGraphFiles, graphContents, folderCoverage } from "@/lib/filePriority.js";
import { sharedCache } from "@/lib/cache.js";
import { jsonError } from "@/lib/llm.js";

const cache = sharedCache("graphs", { max: 50, ttl: 24 * 60 * 60 * 1000 });
const MAX_FILES = 600;

export async function POST(req) {
  try {
    const { owner, repo, sha } = repoParams(await req.json());
    const tree = await loadTree(owner, repo, sha);
    // A partial tree (a huge repo, listed folder by folder) gets a key for exactly its files.
    const key = analysisKey(owner, repo, sha, tree);
    const graph = await cache.wrap(key, async () => {
      const { files } = tree;
      const code = files.filter((f) => isCodeFile(f.path) && f.size < 200000);
      const hasGoMod = files.some((f) => f.path === "go.mod");
      const analysed = selectGraphFiles(code, MAX_FILES);
      const paths = hasGoMod ? [...analysed, "go.mod"] : analysed;
      // The configs TypeScript would look at for these files, plus everything they extend or reference.
      const [configs, loaded] = await Promise.all([
        loadConfigs(
          files.map((f) => f.path),
          analysed,
          (paths) => loadFiles(owner, repo, sha, paths, 8),
          { sizes: new Map(files.map((f) => [f.path, f.size])) },
        ),
        loadFiles(owner, repo, sha, paths, 16),
      ]);

      const goMod = loaded.get("go.mod");
      const contents = graphContents(code, loaded);
      const { nodes, edges, warnings } = buildImportGraph(contents, goMod?.match(/^module\s+(\S+)/m)?.[1], configs);

      return {
        nodes,
        edges,
        warnings,
        analyzedFiles: contents.size,
        totalCodeFiles: code.length,
        ...folderCoverage(code, contents),
        failedFiles: paths.length - loaded.size,
      };
    }, (result) => result.failedFiles === 0);
    return Response.json(graph);
  } catch (error) {
    console.error("POST /api/graph:", error);
    return jsonError(error.message, error.status || 500);
  }
}
