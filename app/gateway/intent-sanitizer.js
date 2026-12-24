// Open-source, strictly allowlisted local intent sanitizer for contextual sponsor cards.
// Guarantee: NEVER forwards source code, file paths, .env values, secrets, emails, URLs, or git remotes.
"use strict";

const EXT_TO_LANGUAGE = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".cs": "csharp",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".h": "c",
  ".c": "c",
  ".rb": "ruby",
  ".php": "php",
  ".sql": "sql",
  ".sh": "shell",
  ".ps1": "shell",
  ".html": "html",
  ".css": "css",
  ".scss": "css",
};

const DEPENDENCY_TO_FRAMEWORK = {
  react: "react",
  "react-dom": "react",
  next: "nextjs",
  vue: "vue",
  nuxt: "nuxt",
  svelte: "svelte",
  "@angular/core": "angular",
  electron: "electron",
  express: "express",
  fastify: "fastify",
  hono: "hono",
  "@nestjs/core": "nestjs",
  fastapi: "fastapi",
  django: "django",
  flask: "flask",
  tailwindcss: "tailwind",
  vite: "vite",
  prisma: "prisma",
  "@prisma/client": "prisma",
  "drizzle-orm": "drizzle",
  "@supabase/supabase-js": "supabase",
  wrangler: "cloudflare",
  pg: "postgres",
  postgres: "postgres",
  redis: "redis",
  ioredis: "redis",
  mongodb: "mongodb",
  mongoose: "mongodb",
  "@modelcontextprotocol/sdk": "mcp",
};

const ALLOWED_LANGUAGES = new Set(Object.values(EXT_TO_LANGUAGE));
const ALLOWED_FRAMEWORKS = new Set([
  ...Object.values(DEPENDENCY_TO_FRAMEWORK),
  "node",
  "spring",
  "rails",
  "laravel",
  "docker",
  "kubernetes",
  "terraform",
]);
const ALLOWED_CATEGORIES = new Set([
  "frontend",
  "backend",
  "fullstack",
  "mobile",
  "devops",
  "data",
  "ai-agent",
  "automation",
  "testing",
  "security",
  "database",
  "general",
]);

function addUnique(list, seen, value, max) {
  if (!value || seen.has(value) || list.length >= max) return;
  seen.add(value);
  list.push(value);
}

/**
 * Extracts strictly allowlisted, coarse-grained intent tags.
 * Arbitrary strings, file contents, paths, secrets, and git metadata are ignored by design.
 */
function sanitizeIntent({
  fileExtensions = [],
  dependencyNames = [],
  languages = [],
  frameworks = [],
  taskCategory = "general",
  region = "GLOBAL",
} = {}) {
  const outLangs = [];
  const seenLangs = new Set();
  const outFrameworks = [];
  const seenFrameworks = new Set();

  if (Array.isArray(languages)) {
    for (const raw of languages) {
      if (typeof raw !== "string") continue;
      const tag = raw.trim().toLowerCase();
      if (ALLOWED_LANGUAGES.has(tag)) addUnique(outLangs, seenLangs, tag, 5);
    }
  }
  if (Array.isArray(fileExtensions)) {
    for (const raw of fileExtensions) {
      if (typeof raw !== "string") continue;
      const ext = raw.trim().toLowerCase();
      const mapped = EXT_TO_LANGUAGE[ext];
      if (mapped) addUnique(outLangs, seenLangs, mapped, 5);
    }
  }

  if (Array.isArray(frameworks)) {
    for (const raw of frameworks) {
      if (typeof raw !== "string") continue;
      const tag = raw.trim().toLowerCase();
      if (ALLOWED_FRAMEWORKS.has(tag)) addUnique(outFrameworks, seenFrameworks, tag, 6);
    }
  }
  if (Array.isArray(dependencyNames)) {
    for (const raw of dependencyNames) {
      if (typeof raw !== "string") continue;
      const dep = raw.trim().toLowerCase();
      const mapped = DEPENDENCY_TO_FRAMEWORK[dep];
      if (mapped) addUnique(outFrameworks, seenFrameworks, mapped, 6);
    }
  }

  const rawCategory = String(taskCategory || "").trim().toLowerCase();
  const rawRegion = String(region || "").trim().toUpperCase();

  return {
    languages: outLangs,
    frameworks: outFrameworks,
    taskCategory: ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : "general",
    region: /^[A-Z]{2,8}$/.test(rawRegion) ? rawRegion : "GLOBAL",
  };
}

module.exports = {
  ALLOWED_LANGUAGES,
  ALLOWED_FRAMEWORKS,
  ALLOWED_CATEGORIES,
  sanitizeIntent,
};
