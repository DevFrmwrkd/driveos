// Dedicated loopback integration gate. --baseline proves the old catalog-wide
// action violates the same deterministic per-invocation budget as the fixed run.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';
import { runLocalScanAnalysis } from './run-local-scan-analysis.mjs';
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const mode = ['--baseline', '--recovery-only', '--scale-only'].includes(args[0]) ? args.shift() : '--scale-only';
const baseline = mode === '--baseline', recoveryOnly = mode === '--recovery-only', scaleOnly = mode === '--scale-only';
let backendSource = repository, sdkRoot, dependencyDirectory;
const selected = new Set();
while (args.length) {
  const key = args.shift(), value = args.shift(); assert.ok(['--backend-source', '--sdk-root', '--dependency-directory'].includes(key) && value && path.isAbsolute(value) && !selected.has(key), 'Use explicit unique local backend/SDK/dependency paths'); selected.add(key);
  const local = fs.realpathSync(value); if (key === '--backend-source') backendSource = local; else if (key === '--sdk-root') sdkRoot = local; else dependencyDirectory = local;
}
await runLocalScanAnalysis({ backendSource, functionalScript: path.join(repository, 'scripts/test-local-analysis-timeout.mjs'), memoryChecks: false,
  ...(sdkRoot ? { convexCli: path.join(sdkRoot, 'node_modules/convex/bin/main.js') } : {}), ...(dependencyDirectory ? { dependencyDirectory } : {}),
  configureBackend({ app, environment }) {
    assert.ok(path.basename(path.dirname(app)).startsWith('driveos-scan-analysis-e2e-'));
    if (baseline) {
      // Pin the pre-fix main baseline. Production used a composed backend;
      // this reproduces the equivalent action loop without claiming deployment.
      const commit = '1cb0e91781390d6cc836c12090704fd8b114d4a7';
      const files = execFileSync('git', ['ls-tree', '-r', '--name-only', commit, 'convex'], { cwd: repository, encoding: 'utf8' }).trim().split(/\r?\n/);
      for (const file of files) if (fs.existsSync(path.join(app, file))) fs.writeFileSync(path.join(app, file), execFileSync('git', ['show', `${commit}:${file}`], { cwd: repository }));
      const future = path.join(app, 'convex/analysisRunner.ts'); if (fs.existsSync(future) && !files.includes('convex/analysisRunner.ts')) fs.unlinkSync(future);
    }
    fs.appendFileSync(path.join(app, 'convex/qaScanAnalysisReview.ts'), '\n' + fs.readFileSync(path.join(repository, 'scripts/fixtures/qaAnalysisTimeout.ts.template'), 'utf8'));
    fs.writeFileSync(path.join(app, 'convex/qaAnalysisBudget.ts'), fs.readFileSync(path.join(repository, 'scripts/fixtures/qaAnalysisBudget.ts.template')));
    for (const module of ['scans', 'duplicates', 'recommendations', 'analysisRunner']) {
      const file = path.join(app, `convex/${module}.ts`); if (!fs.existsSync(file)) continue;
      let text = fs.readFileSync(file, 'utf8');
      const syntax = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS), edits = []; let wrapped = 0;
      function visit(node) {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression) && ['internalAction', 'internalMutation'].includes(node.initializer.expression.text)) {
          const definition = node.initializer.arguments[0], handler = ts.isObjectLiteralExpression(definition) ? definition.properties.find(property => ts.isPropertyAssignment(property) && property.name.getText(syntax) === 'handler')?.initializer : undefined;
          assert.ok(handler && ts.isArrowFunction(handler) && ts.isBlock(handler.body)); const ctx = handler.parameters[0].name.getText(syntax), args = handler.parameters[1]?.name.getText(syntax) || '{}';
          edits.push({ at: handler.body.getStart(syntax) + 1, text: `\nconst qaInvocation = await beginQaBudget(${ctx}, ${args}, "${module}.${node.name.text}"); ${ctx} = qaInvocation.context; try {\n` },
            { at: handler.body.end - 1, text: '\n} catch (qaError) { qaInvocation.failed = true; throw qaError; } finally { await qaInvocation.finish(); }\n' }); wrapped++;
        }
        ts.forEachChild(node, visit);
      }
      visit(syntax);
      for (const edit of edits.sort((a, b) => b.at - a.at)) text = text.slice(0, edit.at) + edit.text + text.slice(edit.at);
      assert.ok(wrapped > 0, `Expected real registered workers in ${module}`);
      fs.writeFileSync(file, 'import { beginQaBudget } from "./qaAnalysisBudget";\n' + text);
    }
    environment.DRIVEOS_TEST_TIMEOUT_BASELINE = baseline ? 'true' : 'false';
    environment.DRIVEOS_TEST_TIMEOUT_RECOVERY_ONLY = recoveryOnly ? 'true' : 'false';
    environment.DRIVEOS_TEST_TIMEOUT_SCALE_ONLY = scaleOnly ? 'true' : 'false';
    environment.DRIVEOS_TEST_TIMEOUT_SOURCE = baseline ? 'pre-fix-main@1cb0e91781390d6cc836c12090704fd8b114d4a7' : backendSource;
    environment.DRIVEOS_TEST_NATIVE_SELF_CANCEL_EXPECTATION = sdkRoot ? 'reject' : 'observe';
  },
});
