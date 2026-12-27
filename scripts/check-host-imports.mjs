// WP-10 import-boundary check: enforces that no host code (server/, shared/, services/) imports `electron`
// directly OR transitively through relative imports, tsconfig paths/baseUrl aliases, package #imports,
// createRequire(), or imported npm packages' node_modules dependency graphs.
//
//   node scripts/check-host-imports.mjs
//
// (No #! line: tests import this file, and Vitest does not strip a #! line that ends in CRLF.)
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODE_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'app-dist',
  'app-stage',
  'app-stage-v2',
  'app-stage-share',
  'release',
  'data',
  'qa',
  '.git',
  '.claude',
  'vendor',
  'target',
]);

export const DEFAULT_HOST_ROOTS = ['server', 'shared', 'services'];

const FORBIDDEN_ELECTRON_RE = /^electron(?:-updater)?(?:\/|$)/;
const BUILTIN_SET = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
]);

export function isForbiddenElectronSpecifier(specifier) {
  return FORBIDDEN_ELECTRON_RE.test(specifier.trim());
}

function isTestFile(relPosix) {
  return /(^|\/)__tests__\//.test(relPosix)
    || /\.test\.[cm]?[jt]sx?$/.test(relPosix)
    || /\.spec\.[cm]?[jt]sx?$/.test(relPosix)
    || /(^|\/)(perf|qa)\//.test(relPosix);
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function stringLiteralText(node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

function isNodeModuleSpecifier(spec) {
  return spec === 'module' || spec === 'node:module';
}

/**
 * Extracts all static and dynamic module specifiers from a JS/TS file using the TypeScript AST
 * (import declarations, export-from declarations, import=require, require(), dynamic import(),
 * import() types, and createRequire() direct/chained/bound calls).
 */
export function extractModuleSpecifiers(filePath, sourceText) {
  const kind = /\.tsx$/i.test(filePath)
    ? ts.ScriptKind.TSX
    : /\.jsx$/i.test(filePath)
      ? ts.ScriptKind.JSX
      : /\.[cm]?js$/i.test(filePath)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, false, kind);

  const createRequireFns = new Set(['createRequire']);
  const moduleNamespaces = new Set();
  const requireAliases = new Set();

  const isCreateRequireExpr = (expr) => {
    if (!expr) return false;
    if (ts.isParenthesizedExpression(expr)) return isCreateRequireExpr(expr.expression);
    if (ts.isIdentifier(expr)) return createRequireFns.has(expr.text);
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'createRequire') {
      if (ts.isIdentifier(expr.expression) && moduleNamespaces.has(expr.expression.text)) return true;
      if (ts.isCallExpression(expr.expression)
        && ts.isIdentifier(expr.expression.expression)
        && expr.expression.expression.text === 'require'
        && isNodeModuleSpecifier(stringLiteralText(expr.expression.arguments[0]) ?? '')) {
        return true;
      }
      return true;
    }
    return false;
  };

  const isCreateRequireCall = (node) => ts.isCallExpression(node) && isCreateRequireExpr(node.expression);

  // Pass 1: discover createRequire imports/bindings and bound require variables.
  const discoverBindings = (node) => {
    if (ts.isImportDeclaration(node)) {
      const modSpec = stringLiteralText(node.moduleSpecifier);
      if (modSpec && isNodeModuleSpecifier(modSpec) && node.importClause) {
        if (node.importClause.name) moduleNamespaces.add(node.importClause.name.text);
        const bindings = node.importClause.namedBindings;
        if (bindings) {
          if (ts.isNamespaceImport(bindings)) {
            moduleNamespaces.add(bindings.name.text);
          } else if (ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              const imported = el.propertyName ? el.propertyName.text : el.name.text;
              if (imported === 'createRequire') createRequireFns.add(el.name.text);
            }
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = node.initializer;
      if (ts.isIdentifier(node.name)) {
        if (isCreateRequireCall(init)) {
          requireAliases.add(node.name.text);
        } else if (isCreateRequireExpr(init)) {
          createRequireFns.add(node.name.text);
        } else if (ts.isCallExpression(init)
          && ts.isIdentifier(init.expression)
          && init.expression.text === 'require'
          && isNodeModuleSpecifier(stringLiteralText(init.arguments[0]) ?? '')) {
          moduleNamespaces.add(node.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        const fromNodeModule = (ts.isIdentifier(init) && moduleNamespaces.has(init.text))
          || (ts.isCallExpression(init)
            && ts.isIdentifier(init.expression)
            && init.expression.text === 'require'
            && isNodeModuleSpecifier(stringLiteralText(init.arguments[0]) ?? ''));
        if (fromNodeModule) {
          for (const el of node.name.elements) {
            const prop = el.propertyName ? (ts.isIdentifier(el.propertyName) ? el.propertyName.text : undefined) : (ts.isIdentifier(el.name) ? el.name.text : undefined);
            if (prop === 'createRequire' && ts.isIdentifier(el.name)) {
              createRequireFns.add(el.name.text);
            }
          }
        }
      }
    } else if (ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(node.left)) {
      if (isCreateRequireCall(node.right)) requireAliases.add(node.left.text);
      else if (isCreateRequireExpr(node.right)) createRequireFns.add(node.left.text);
    }
    ts.forEachChild(node, discoverBindings);
  };
  discoverBindings(sf);

  // Pass 2: collect all module specifiers.
  const specifiers = new Set();
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const spec = stringLiteralText(node.moduleSpecifier);
      if (spec) specifiers.add(spec);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const spec = stringLiteralText(node.moduleSpecifier);
      if (spec) specifiers.add(spec);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const spec = stringLiteralText(node.moduleReference.expression);
      if (spec) specifiers.add(spec);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const spec = stringLiteralText(node.argument.literal);
      if (spec) specifiers.add(spec);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const expr = ts.isParenthesizedExpression(node.expression) ? node.expression.expression : node.expression;
      const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(expr) && (expr.text === 'require' || requireAliases.has(expr.text));
      const isRequireResolve = ts.isPropertyAccessExpression(expr)
        && expr.name.text === 'resolve'
        && ts.isIdentifier(expr.expression)
        && (expr.expression.text === 'require' || requireAliases.has(expr.expression.text));
      const isChainedCreateRequire = isCreateRequireCall(expr);
      if (isDynamicImport || isRequire || isRequireResolve || isChainedCreateRequire) {
        const spec = stringLiteralText(node.arguments[0]);
        if (spec) specifiers.add(spec);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return [...specifiers];
}

function candidatePathsFor(baseAbs) {
  const ext = path.extname(baseAbs).toLowerCase();
  const stem = ext ? baseAbs.slice(0, -ext.length) : baseAbs;
  const out = [];
  if (ext === '.js') {
    out.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.js`, `${stem}.mjs`, `${stem}.d.ts`);
  } else if (ext === '.mjs') {
    out.push(`${stem}.mts`, `${stem}.mjs`);
  } else if (ext === '.cjs') {
    out.push(`${stem}.cts`, `${stem}.cjs`);
  } else if (ext === '.jsx') {
    out.push(`${stem}.tsx`, `${stem}.jsx`);
  } else if (ext) {
    out.push(baseAbs);
  } else {
    out.push(
      `${baseAbs}.ts`,
      `${baseAbs}.tsx`,
      `${baseAbs}.mts`,
      `${baseAbs}.cts`,
      `${baseAbs}.js`,
      `${baseAbs}.mjs`,
      `${baseAbs}.cjs`,
      path.join(baseAbs, 'index.ts'),
      path.join(baseAbs, 'index.tsx'),
      path.join(baseAbs, 'index.mts'),
      path.join(baseAbs, 'index.js'),
      path.join(baseAbs, 'index.mjs'),
      path.join(baseAbs, 'index.cjs'),
    );
  }
  return out;
}

function resolveCandidateWithinRoot(baseAbs, rootAbs) {
  const rootPrefix = rootAbs.endsWith(path.sep) ? rootAbs : `${rootAbs}${path.sep}`;
  for (const candidate of candidatePathsFor(baseAbs)) {
    const resolved = path.resolve(candidate);
    if (resolved !== rootAbs && !resolved.toLowerCase().startsWith(rootPrefix.toLowerCase())) continue;
    try {
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

function resolveRelativeTarget(fromAbs, specifier, rootAbs) {
  if (!specifier.startsWith('.')) return undefined;
  const baseAbs = path.resolve(path.dirname(fromAbs), specifier);
  return resolveCandidateWithinRoot(baseAbs, rootAbs);
}

function readTsConfigMerged(configPath, seen = new Set()) {
  const abs = path.resolve(configPath);
  const key = abs.toLowerCase();
  if (seen.has(key) || !fs.existsSync(abs)) return { baseUrlDirs: [], pathRules: [] };
  seen.add(key);

  const read = ts.readConfigFile(abs, (p) => fs.readFileSync(p, 'utf8'));
  if (read.error || !read.config || typeof read.config !== 'object') {
    return { baseUrlDirs: [], pathRules: [] };
  }

  const configDir = path.dirname(abs);
  const compilerOptions = read.config.compilerOptions ?? {};
  const inherited = { baseUrlDirs: [], pathRules: [] };

  const extendsList = Array.isArray(read.config.extends)
    ? read.config.extends
    : typeof read.config.extends === 'string'
      ? [read.config.extends]
      : [];
  for (const ext of extendsList) {
    if (typeof ext !== 'string' || !ext.startsWith('.')) continue;
    const rawExt = path.resolve(configDir, ext);
    const extPath = fs.existsSync(rawExt) && fs.statSync(rawExt).isFile()
      ? rawExt
      : fs.existsSync(`${rawExt}.json`)
        ? `${rawExt}.json`
        : undefined;
    if (extPath) {
      const parent = readTsConfigMerged(extPath, seen);
      inherited.baseUrlDirs.push(...parent.baseUrlDirs);
      inherited.pathRules.push(...parent.pathRules);
    }
  }

  const ownBaseUrl = typeof compilerOptions.baseUrl === 'string'
    ? path.resolve(configDir, compilerOptions.baseUrl)
    : undefined;
  const pathsBase = ownBaseUrl ?? inherited.baseUrlDirs[0] ?? configDir;
  const pathRules = [];
  if (compilerOptions.paths && typeof compilerOptions.paths === 'object') {
    for (const [pattern, targets] of Object.entries(compilerOptions.paths)) {
      if (!Array.isArray(targets)) continue;
      const cleanTargets = targets.filter((t) => typeof t === 'string');
      if (cleanTargets.length > 0) {
        pathRules.push({ pattern, targets: cleanTargets, baseDir: pathsBase });
      }
    }
  }
  pathRules.push(...inherited.pathRules);

  const baseUrlDirs = [];
  if (ownBaseUrl) baseUrlDirs.push(ownBaseUrl);
  baseUrlDirs.push(...inherited.baseUrlDirs);
  return { baseUrlDirs, pathRules };
}

function loadTsConfigAliases(rootAbs) {
  const pathRules = [];
  const baseUrlDirs = [];
  const seenBase = new Set();
  const seenRule = new Set();

  let entries = [];
  try {
    entries = fs.readdirSync(rootAbs, { withFileTypes: true });
  } catch {
    return { pathRules, baseUrlDirs };
  }

  const tsconfigs = entries
    .filter((e) => e.isFile() && /^tsconfig(?:\..+)?\.json$/i.test(e.name))
    .map((e) => path.join(rootAbs, e.name))
    .sort();

  for (const cfg of tsconfigs) {
    const merged = readTsConfigMerged(cfg);
    for (const dir of merged.baseUrlDirs) {
      const k = dir.toLowerCase();
      if (!seenBase.has(k)) {
        seenBase.add(k);
        baseUrlDirs.push(dir);
      }
    }
    for (const rule of merged.pathRules) {
      const k = `${rule.baseDir.toLowerCase()}|${rule.pattern}|${rule.targets.join(',')}`;
      if (!seenRule.has(k)) {
        seenRule.add(k);
        pathRules.push(rule);
      }
    }
  }

  // Exact rules first, then longer wildcard prefix first.
  pathRules.sort((a, b) => {
    const aStar = a.pattern.indexOf('*');
    const bStar = b.pattern.indexOf('*');
    if (aStar === -1 && bStar !== -1) return -1;
    if (aStar !== -1 && bStar === -1) return 1;
    return b.pattern.length - a.pattern.length;
  });

  return { pathRules, baseUrlDirs };
}

function collectImportTargetStrings(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectImportTargetStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const val of Object.values(value)) collectImportTargetStrings(val, out);
  }
  return out;
}

function matchWildcardPattern(pattern, specifier) {
  const star = pattern.indexOf('*');
  if (star === -1) {
    return pattern === specifier ? { matched: true, starMatch: '' } : { matched: false, starMatch: '' };
  }
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) {
    return { matched: false, starMatch: '' };
  }
  if (specifier.length < prefix.length + suffix.length) {
    return { matched: false, starMatch: '' };
  }
  return { matched: true, starMatch: specifier.slice(prefix.length, specifier.length - suffix.length) };
}

function createPackageImportsResolver(rootAbs) {
  const cache = new Map();
  const rootLower = rootAbs.toLowerCase();

  const readPkgImports = (dirAbs) => {
    const key = dirAbs.toLowerCase();
    if (cache.has(key)) return cache.get(key);
    const pkgPath = path.join(dirAbs, 'package.json');
    let rules = null;
    if (fs.existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (parsed && parsed.imports && typeof parsed.imports === 'object') {
          rules = Object.entries(parsed.imports).map(([pattern, target]) => ({
            pattern,
            targets: collectImportTargetStrings(target),
            baseDir: dirAbs,
          }));
          rules.sort((a, b) => {
            const aStar = a.pattern.indexOf('*');
            const bStar = b.pattern.indexOf('*');
            if (aStar === -1 && bStar !== -1) return -1;
            if (aStar !== -1 && bStar === -1) return 1;
            return b.pattern.length - a.pattern.length;
          });
        } else {
          rules = [];
        }
      } catch {
        rules = [];
      }
    }
    cache.set(key, rules);
    return rules;
  };

  return (fromAbs, specifier) => {
    const matches = [];
    let dir = path.dirname(fromAbs);
    while (true) {
      const rules = readPkgImports(dir);
      if (rules !== null) {
        for (const rule of rules) {
          const m = matchWildcardPattern(rule.pattern, specifier);
          if (!m.matched) continue;
          for (const target of rule.targets) {
            const substituted = target.includes('*') ? target.replace(/\*/g, m.starMatch) : target;
            if (substituted.startsWith('.')) {
              const resolved = resolveCandidateWithinRoot(path.resolve(rule.baseDir, substituted), rootAbs);
              if (resolved) matches.push({ kind: 'file', target: resolved });
            } else {
              matches.push({ kind: 'specifier', target: substituted });
            }
          }
          if (matches.length > 0) return matches;
        }
        break;
      }
      if (dir.toLowerCase() === rootLower) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return matches;
  };
}

function resolveTsAliases(specifier, rootAbs, tsAliases) {
  const files = [];
  for (const rule of tsAliases.pathRules) {
    const m = matchWildcardPattern(rule.pattern, specifier);
    if (!m.matched) continue;
    for (const target of rule.targets) {
      const substituted = target.includes('*') ? target.replace(/\*/g, m.starMatch) : target;
      const resolved = resolveCandidateWithinRoot(path.resolve(rule.baseDir, substituted), rootAbs);
      if (resolved) files.push(resolved);
    }
    if (files.length > 0) return files;
  }

  for (const baseDir of tsAliases.baseUrlDirs) {
    const resolved = resolveCandidateWithinRoot(path.resolve(baseDir, specifier), rootAbs);
    if (resolved) {
      files.push(resolved);
      return files;
    }
  }
  return files;
}

function extractBarePackageName(specifier) {
  const s = specifier.trim();
  if (!s || s.startsWith('.') || s.startsWith('/') || s.startsWith('#')) return undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return undefined;
  if (BUILTIN_SET.has(s)) return undefined;
  if (s.startsWith('@')) {
    const parts = s.split('/');
    if (parts.length < 2 || !parts[0] || !parts[1]) return undefined;
    return `${parts[0]}/${parts[1]}`;
  }
  const slash = s.indexOf('/');
  const pkg = slash === -1 ? s : s.slice(0, slash);
  if (!pkg || BUILTIN_SET.has(pkg)) return undefined;
  return pkg;
}

function findInstalledPackageJson(pkgName, startDirAbs, rootAbs) {
  const rootLower = rootAbs.toLowerCase();
  const pkgParts = pkgName.split('/');
  let dir = path.resolve(startDirAbs);
  while (true) {
    const pkgDir = path.join(dir, 'node_modules', ...pkgParts);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    try {
      if (fs.statSync(pkgJsonPath).isFile()) {
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        return { pkgDir, pkgJson };
      }
    } catch {
      // Continue walking up.
    }
    if (dir.toLowerCase() === rootLower) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    // Stay inside rootAbs if startDirAbs was inside rootAbs.
    if (!parent.toLowerCase().startsWith(rootLower)) break;
    dir = parent;
  }
  return undefined;
}

function directRuntimeDependenciesOf(pkgJson) {
  const deps = new Set();
  const addKeys = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const k of Object.keys(obj)) deps.add(k);
  };
  addKeys(pkgJson.dependencies);
  addKeys(pkgJson.optionalDependencies);
  if (pkgJson.peerDependencies && typeof pkgJson.peerDependencies === 'object') {
    const meta = pkgJson.peerDependenciesMeta && typeof pkgJson.peerDependenciesMeta === 'object'
      ? pkgJson.peerDependenciesMeta
      : {};
    for (const k of Object.keys(pkgJson.peerDependencies)) {
      if (meta[k]?.optional === true) continue;
      deps.add(k);
    }
  }
  return [...deps];
}

function createPackageChainFinder(rootAbs) {
  /** @type {Map<string, string[] | null>} */
  const cacheByPkgDir = new Map();
  /** @type {Map<string, string[] | null>} */
  const cacheByLookup = new Map();

  const searchFromPackage = (entryPkgName, startDirAbs) => {
    const lookupKey = `${startDirAbs.toLowerCase()}::${entryPkgName}`;
    if (cacheByLookup.has(lookupKey)) return cacheByLookup.get(lookupKey);

    const first = findInstalledPackageJson(entryPkgName, startDirAbs, rootAbs);
    if (!first) {
      cacheByLookup.set(lookupKey, null);
      return null;
    }

    const firstDirKey = first.pkgDir.toLowerCase();
    if (cacheByPkgDir.has(firstDirKey)) {
      const cached = cacheByPkgDir.get(firstDirKey);
      cacheByLookup.set(lookupKey, cached);
      return cached;
    }

    // BFS over installed package dependency graph so shortest chain is returned and cycles terminate cleanly.
    const queue = [{ pkgName: entryPkgName, pkgDir: first.pkgDir, pkgJson: first.pkgJson, chain: [entryPkgName] }];
    const visited = new Set([firstDirKey]);
    let foundChain = null;

    while (queue.length > 0 && !foundChain) {
      const cur = queue.shift();
      for (const dep of directRuntimeDependenciesOf(cur.pkgJson)) {
        if (isForbiddenElectronSpecifier(dep)) {
          foundChain = [...cur.chain, dep];
          break;
        }
        const nextPkg = findInstalledPackageJson(dep, cur.pkgDir, rootAbs);
        if (!nextPkg) continue;
        const nextDirKey = nextPkg.pkgDir.toLowerCase();
        if (visited.has(nextDirKey)) continue;
        visited.add(nextDirKey);
        queue.push({
          pkgName: dep,
          pkgDir: nextPkg.pkgDir,
          pkgJson: nextPkg.pkgJson,
          chain: [...cur.chain, dep],
        });
      }
    }

    cacheByPkgDir.set(firstDirKey, foundChain);
    cacheByLookup.set(lookupKey, foundChain);
    return foundChain;
  };

  return searchFromPackage;
}

function walkCodeFiles(rootAbs, dirRel) {
  const full = path.join(rootAbs, dirRel);
  if (!fs.existsSync(full)) return [];
  const results = [];
  const entries = fs.readdirSync(full, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkCodeFiles(rootAbs, rel));
    } else if (entry.isFile() && CODE_RE.test(entry.name) && !isTestFile(rel)) {
      results.push(path.resolve(rootAbs, rel));
    }
  }
  return results;
}

/**
 * Checks all non-test host entrypoints under `hostRoots` (default `server/`, `shared/`, `services/`),
 * following relative imports, tsconfig paths/baseUrl aliases, package #imports, createRequire(),
 * and imported npm packages' transitive node_modules dependencies.
 * Returns `{ checkedFiles, violations }`.
 */
export function checkHostImports(root = REPO_ROOT, options = {}) {
  const rootAbs = path.resolve(root);
  const hostRoots = options.hostRoots ?? DEFAULT_HOST_ROOTS;
  const entrypoints = hostRoots.flatMap((dir) => walkCodeFiles(rootAbs, dir)).sort();
  const tsAliases = loadTsConfigAliases(rootAbs);
  const resolvePkgImports = createPackageImportsResolver(rootAbs);
  const findForbiddenPkgChain = createPackageChainFinder(rootAbs);

  /** @type {Map<string, { forbiddenChains: Array<{ specifier: string, tail: string[] }>, resolvedFiles: string[] }>} */
  const edgeCache = new Map();

  const getEdges = (fileAbs) => {
    const key = fileAbs.toLowerCase();
    const cached = edgeCache.get(key);
    if (cached) return cached;

    const forbiddenChains = [];
    const resolvedFiles = [];
    const seenFiles = new Set();
    let text = '';
    try {
      text = fs.readFileSync(fileAbs, 'utf8');
    } catch {
      const empty = { forbiddenChains, resolvedFiles };
      edgeCache.set(key, empty);
      return empty;
    }

    const addFile = (targetAbs) => {
      const k = targetAbs.toLowerCase();
      if (!seenFiles.has(k)) {
        seenFiles.add(k);
        resolvedFiles.push(targetAbs);
      }
    };

    const handleSpecifier = (spec) => {
      if (isForbiddenElectronSpecifier(spec)) {
        forbiddenChains.push({ specifier: spec, tail: [spec] });
        return;
      }
      if (spec.startsWith('.')) {
        const target = resolveRelativeTarget(fileAbs, spec, rootAbs);
        if (target) addFile(target);
        return;
      }
      if (spec.startsWith('#')) {
        const mapped = resolvePkgImports(fileAbs, spec);
        for (const item of mapped) {
          if (item.kind === 'file') addFile(item.target);
          else handleSpecifier(item.target);
        }
        return;
      }
      const aliasFiles = resolveTsAliases(spec, rootAbs, tsAliases);
      if (aliasFiles.length > 0) {
        for (const f of aliasFiles) addFile(f);
        return;
      }
      const pkgName = extractBarePackageName(spec);
      if (pkgName) {
        const pkgChain = findForbiddenPkgChain(pkgName, path.dirname(fileAbs));
        if (pkgChain && pkgChain.length > 0) {
          forbiddenChains.push({ specifier: pkgChain[pkgChain.length - 1], tail: pkgChain });
        }
      }
    };

    for (const spec of extractModuleSpecifiers(fileAbs, text)) {
      handleSpecifier(spec);
    }

    const edges = { forbiddenChains, resolvedFiles };
    edgeCache.set(key, edges);
    return edges;
  };

  /** @type {Array<{ entrypoint: string, specifier: string, chain: string[] }>} */
  const violations = [];

  for (const entryAbs of entrypoints) {
    // BFS from this host entrypoint so reported chains are shortest & cycles terminate cleanly.
    const queue = [{ file: entryAbs, chain: [toPosix(path.relative(rootAbs, entryAbs))] }];
    const visited = new Set([entryAbs.toLowerCase()]);

    let foundForEntry = false;
    while (queue.length > 0 && !foundForEntry) {
      const current = queue.shift();
      const edges = getEdges(current.file);
      if (edges.forbiddenChains.length > 0) {
        for (const hit of edges.forbiddenChains) {
          violations.push({
            entrypoint: current.chain[0],
            specifier: hit.specifier,
            chain: [...current.chain, ...hit.tail],
          });
        }
        foundForEntry = true;
        break;
      }
      for (const nextAbs of edges.resolvedFiles) {
        const nextKey = nextAbs.toLowerCase();
        if (visited.has(nextKey)) continue;
        visited.add(nextKey);
        queue.push({
          file: nextAbs,
          chain: [...current.chain, toPosix(path.relative(rootAbs, nextAbs))],
        });
      }
    }
  }

  return { checkedFiles: entrypoints.length, violations };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCli) {
  const result = checkHostImports(REPO_ROOT);
  if (result.violations.length > 0) {
    console.error(
      `Host import-boundary check failed: ${result.violations.length} host file${result.violations.length === 1 ? '' : 's'} reach electron (directly or transitively):`,
    );
    for (const v of result.violations) {
      console.error(`  ${v.chain.join(' -> ')}`);
    }
    process.exit(1);
  }
  console.log(`Host import-boundary check passed (${result.checkedFiles} host files checked; zero direct or transitive electron imports).`);
}
