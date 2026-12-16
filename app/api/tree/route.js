import { listDir, canCrawl, rateLimit, repoParams } from "@/lib/github.js";
import { jsonError } from "@/lib/llm.js";

// Lists one folder of a lazily loaded repo: { owner, repo, sha, path,
// recursive?, background? }. Background crawl requests are refused once
// GitHub reports that only a small reserve of API calls is left, so folders
// the user opens can still load.
export async function POST(req) {
  try {
    const body = await req.json();
    const { owner, repo, sha } = repoParams(body);
    const path = typeof body.path === "string" ? body.path.replace(/\/+$/, "") : "";
    if (body.background && !canCrawl()) return Response.json({ path, deferred: true, rate: rateLimit() });

    const listing = await listDir(owner, repo, sha, path, { recursive: Boolean(body.recursive) });
    return Response.json({ ...listing, rate: rateLimit() });
  } catch (error) {
    console.error("POST /api/tree:", error);
    return jsonError(error.message, error.status || 500);
  }
}
