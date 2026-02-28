import express from "express";
import http from "http";
import fs from "fs/promises";
import { exec } from "child_process";
import { promisify } from "util";
import type { Socket } from "net";
import { WebSocketServer } from "ws";
import { createProxyMiddleware, responseInterceptor } from "http-proxy-middleware";
import { GoogleGenerativeAI } from "@google/generative-ai";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

const genAI = new GoogleGenerativeAI(process.env.API_KEY || "");

function resolveProjectPath(relativePath: string): string {
  const projectRoot = process.env.PROJECT_PATH || process.cwd();
  const resolved = path.resolve(projectRoot, relativePath.replace(/^\//, ""));
  const root = path.resolve(projectRoot);
  if (!resolved.startsWith(root)) {
    throw new Error("Path outside project");
  }
  return resolved;
}

export function startDevServer() {
  const app = express();
  app.use(express.json());

  /* ---------------- SERVE UI FILES ---------------- */

  // Serve from src/ui (dist doesn't include static assets)
  const uiPath = path.join(__dirname, "../../src/ui");
  app.use("/ui", express.static(uiPath));

  /* ---------------- SAVE TO SOURCE API ---------------- */

  function toJsx(html: string): string {
    return html.replace(/\bclass=/g, "className=");
  }

  function stripDataAttrs(html: string): string {
    return html.replace(/\s+data-[a-zA-Z0-9-]+(="[^"]*")?/g, "");
  }

  function makeFlexibleRegex(search: string): RegExp {
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(escaped.replace(/\s+/g, "\\s+"), "s");
  }

  async function applyReplace(
    fullPath: string,
    search: string,
    replace: string
  ): Promise<boolean> {
    let content = await fs.readFile(fullPath, "utf8");
    if (content.includes(search)) {
      content = content.replace(search, replace);
    } else {
      const regex = makeFlexibleRegex(search);
      if (!regex.test(content)) return false;
      content = content.replace(regex, replace);
    }
    await fs.writeFile(fullPath, content, "utf8");
    return true;
  }

  async function applyReplaceWithVariants(
    fullPath: string,
    searchRaw: string,
    replaceRaw: string,
    convertToJsx: boolean
  ): Promise<boolean> {
    const replace = convertToJsx ? toJsx(replaceRaw.trim()) : replaceRaw.trim();
    const searchVariants = [
      searchRaw.trim(),
      toJsx(searchRaw.trim()),
      stripDataAttrs(searchRaw.trim()),
      stripDataAttrs(toJsx(searchRaw.trim())),
    ];
    const seen = new Set<string>();
    for (const s of searchVariants) {
      if (!s || seen.has(s)) continue;
      seen.add(s);
      const ok = await applyReplace(fullPath, s, replace);
      if (ok) return true;
    }
    return false;
  }

  async function applyReplaceFlexible(
    fullPath: string,
    search: string,
    replace: string
  ): Promise<boolean> {
    let content = await fs.readFile(fullPath, "utf8");
    if (content.includes(search)) {
      content = content.replace(search, replace);
    } else {
      const regex = makeFlexibleRegex(search);
      if (!regex.test(content)) return false;
      content = content.replace(regex, replace);
    }
    await fs.writeFile(fullPath, content, "utf8");
    return true;
  }

  async function aiAssistedReplace(
    fullPath: string,
    domOldHtml: string,
    newHtml: string
  ): Promise<{ ok: boolean; error?: string }> {
    const content = await fs.readFile(fullPath, "utf8");
    const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
    const maxLen = 12000;

    const trySearchReplace = async (search: string, replace: string): Promise<boolean> => {
      if (await applyReplace(fullPath, search, replace)) return true;
      return applyReplaceFlexible(fullPath, search, replace);
    };

    const prompt1 = `Edit this React/Next.js file. Replace the JSX that renders to the first HTML with the second HTML (as JSX: className not class).

RENDERED (DOM - find matching JSX in source):
${domOldHtml.slice(0, maxLen)}

NEW (convert to JSX):
${newHtml.slice(0, maxLen)}

SOURCE FILE:
${content}

Return ONLY JSON: {"search":"<exact substring from source>","replace":"<replacement>"}
The search string must exist verbatim in the source.`;

    try {
      const result = await model.generateContent(prompt1);
      const text = result.response.text();
      const jsonMatch = text.match(/\{[\s\S]*?\}\s*(?=\}|$)/);
      if (!jsonMatch) return { ok: false, error: "AI did not return valid JSON" };
      const parsed = JSON.parse(jsonMatch[0]) as { search?: string; replace?: string };
      const search = parsed.search?.trim();
      const replace = parsed.replace?.trim();
      if (!search || !replace) return { ok: false, error: "AI response missing search or replace" };

      let ok = await trySearchReplace(search, replace);
      if (ok) return { ok: true };

      const prompt2 = `Return the COMPLETE modified file. Replace ONLY the JSX that produces the first HTML block with the second (as valid JSX: className not class). Keep everything else identical.

OLD RENDERED (find this in source):
${domOldHtml.slice(0, 4000)}

NEW (as JSX):
${newHtml.slice(0, 4000)}

CURRENT FILE:
${content}

Return the ENTIRE modified file. No markdown, no \`\`\` wrapper.`;

      const result2 = await model.generateContent(prompt2);
      let fullFile = result2.response.text().trim();
      fullFile = fullFile.replace(/^```(?:tsx?|jsx?|html)?\s*\n?|\n?```$/g, "");
      const isReasonable = fullFile.length > 400 && fullFile.length < content.length * 2 + 5000;
      const hasStructure = fullFile.includes("export") || fullFile.includes("return");
      if (isReasonable && hasStructure) {
        await fs.writeFile(fullPath, fullFile, "utf8");
        return { ok: true };
      }
      return { ok: false, error: "AI search string not found. Try selecting a smaller element." };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  app.post("/api/apply-to-source", async (req, res) => {
    try {
      const { filePath, searchText, replaceText, convertToJsx } = req.body;
      if (!filePath || !searchText || !replaceText) {
        res.status(400).json({ error: "Missing filePath, searchText, or replaceText" });
        return;
      }
      const fullPath = resolveProjectPath(filePath);
      try {
        await fs.access(fullPath);
      } catch (accessErr: unknown) {
        const projectRoot = process.env.PROJECT_PATH || process.cwd();
        res.status(404).json({
          error: `File not found: ${fullPath}. Set PROJECT_PATH in .env to your app root (e.g. the folder with app/page.tsx). Current: ${projectRoot}`,
        });
        return;
      }
      let ok = await applyReplaceWithVariants(
        fullPath,
        searchText,
        replaceText,
        !!convertToJsx
      );
      if (!ok) {
        const aiResult = await aiAssistedReplace(fullPath, searchText, replaceText);
        if (aiResult.ok) {
          res.json({ success: true, path: fullPath });
          return;
        }
        res.status(404).json({
          error: aiResult.error || "Could not find matching content. Try a smaller element or edit manually.",
        });
        return;
      }
      res.json({ success: true, path: fullPath });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  app.post("/api/create-pr", async (req, res) => {
    try {
      const { filePath, searchText, replaceText, convertToJsx, title } = req.body;
      if (!filePath || !searchText || !replaceText) {
        res.status(400).json({ error: "Missing filePath, searchText, or replaceText" });
        return;
      }
      const fullPath = resolveProjectPath(filePath);
      let ok = await applyReplaceWithVariants(
        fullPath,
        searchText,
        replaceText,
        !!convertToJsx
      );
      if (!ok) {
        const aiResult = await aiAssistedReplace(fullPath, searchText, replaceText);
        if (!aiResult.ok) {
          res.status(404).json({
            error: aiResult.error || "Could not find matching content.",
          });
          return;
        }
      }

      const projectRoot = process.env.PROJECT_PATH || process.cwd();
      const execAsync = promisify(exec);
      const branch = `frontman-${Date.now()}`;
      const relPath = path.relative(projectRoot, fullPath);
      await execAsync(`git checkout -b ${branch}`, { cwd: projectRoot });
      await execAsync(`git add "${relPath}"`, { cwd: projectRoot });
      await execAsync(`git commit -m "Frontman: ${title || "Apply changes"}"`, { cwd: projectRoot });
      try {
        await execAsync(`git push -u origin ${branch}`, { cwd: projectRoot });
        const prTitle = title || "Frontman: Apply UI changes";
        const { stdout } = await execAsync(`gh pr create --title "${prTitle}" --body "Changes applied via Frontman"`, { cwd: projectRoot });
        res.json({ success: true, branch, pr: stdout?.trim() });
      } catch (pushErr) {
        res.json({ success: true, branch, committed: true, error: "Pushed failed. Run: git push -u origin " + branch });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: msg });
    }
  });

  /* ---------------- PROXY TARGET APP ---------------- */

  const SIDEBAR_SCRIPT = '<script src="/ui/sidebar.js"></script>';

  const proxy = createProxyMiddleware({
    target: "http://localhost:3000",
    changeOrigin: true,
    ws: true,
    selfHandleResponse: true,

    on: {
      proxyRes: responseInterceptor(
        async (responseBuffer, proxyRes, req, res) => {
          delete proxyRes.headers["content-security-policy"];
          delete proxyRes.headers["content-security-policy-report-only"];

          const contentType =
            proxyRes.headers["content-type"]?.toString() || "";
          if (
            contentType.includes("text/html") &&
            responseBuffer.includes("</body>") &&
            !responseBuffer.includes("/ui/sidebar.js")
          ) {
            const html = responseBuffer.toString("utf8");
            const injected = html.replace(
              "</body>",
              `${SIDEBAR_SCRIPT}</body>`
            );
            return injected;
          }
          return responseBuffer;
        }
      )
    }
  });
  app.use(proxy);

  /* ---------------- SERVER + WEBSOCKET ---------------- */

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  // Route WebSocket upgrades: /ai-ws -> our server, everything else -> proxy to Next.js (HMR)
  server.on("upgrade", (req, socket, head) => {
    const pathname = req.url?.split("?")[0] || "";
    if (pathname === "/ai-ws") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    } else {
      proxy.upgrade!(req, socket as Socket, head);
    }
  });

  const SYSTEM_PROMPT = `You are an HTML/CSS assistant. Return ONLY valid HTML for the updated element.
- For layout changes (grid columns, flex, spacing): modify the CONTAINER element's classes (e.g. grid-cols-2 → grid-cols-3).
- Preserve the full structure and all child elements. Keep class names, attributes, and nesting intact.
- Return raw HTML only. No markdown, no explanations, no code blocks.`;

  wss.on("connection", (ws) => {
    ws.on("message", async (message) => {
      const prompt = message.toString();

      try {
        const model = genAI.getGenerativeModel({
          model: "gemini-2.5-flash"
        });

        const fullPrompt = SYSTEM_PROMPT + "\n\n" + prompt;
        const result = await model.generateContent(fullPrompt);
        const text = result.response.text();

        ws.send(text);
      } catch (err) {
        ws.send(
          "Error generating response: " +
            (err instanceof Error ? err.message : String(err))
        );
      }
    });
  });

  server.listen(3007, () => {
    console.log("Frontman running at http://localhost:3007");
    const projPath = process.env.PROJECT_PATH || process.cwd();
    if (!process.env.PROJECT_PATH) {
      console.log("Save to source uses:", projPath, "(set PROJECT_PATH in .env for your app root)");
    }
  });
}