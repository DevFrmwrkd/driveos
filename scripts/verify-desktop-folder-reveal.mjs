// Native OS handoff verification for disposable hosted builders only. Native
// confirmation responses are automated through the owned main debugger; the
// protocol association, packaged application, CLI and file-manager are real.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const within = (root, filename) => {
  const relative = path.relative(path.resolve(root), path.resolve(filename));
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};

export async function verifyDesktopFolderReveal({ main, executable, fixture, home, profile, evidence, platform }) {
  assert.equal(process.env.GITHUB_ACTIONS, "true", "Native folder checks require a disposable hosted runner.");
  assert.ok(process.env.RUNNER_TEMP && within(process.env.RUNNER_TEMP, fixture));
  for (const filename of [executable, home, profile, evidence]) assert.ok(within(fixture, filename));
  assert.ok(["win32", "darwin"].includes(process.platform));
  async function evaluate(expression) {
    const result = await main.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.ok(!result.exceptionDetails, "Packaged main debugger evaluation failed: " + JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  const run = (binary, args) => execFileSync(binary, args, { encoding: "utf8", timeout: 20_000, windowsHide: true,
    env: { ...process.env, DRIVEOS_AGENT_HOME: home } }).trim();
  const configPath = path.join(home, "driveos-config.json"), originalConfig = fs.readFileSync(configPath, "utf8");
  const config = JSON.parse(originalConfig), media = path.join(fixture, "native-folder-media");
  fs.mkdirSync(media);
  const selected = path.join(media, "Native folder smoke & keep.mov"), bytes = "Synthetic native folder handoff. Do not modify.";
  fs.writeFileSync(selected, bytes);
  const token = crypto.randomBytes(32).toString("hex"), calls = [];
  const machineId = "native-folder-machine", tenantId = "native-folder-tenant";
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      calls.push({ path: request.url, authorized: request.headers.authorization === "Bearer " + token, body });
      const allowed = request.url === "/api/agentIdentity" && request.headers.authorization === "Bearer " + token;
      response.writeHead(allowed ? 200 : 403, { "content-type": "application/json" });
      response.end(JSON.stringify(allowed ? { success: true, machineId, tenantId, name: config.machineName } : { error: "Unexpected synthetic request" }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const backend = `http://127.0.0.1:${server.address().port}`;
  const link = (machine = machineId) => "driveos://reveal?" + new URLSearchParams({ v: "1", machine, tenant: tenantId, backend, path: selected });
  let installedHook = false, lastWindowsObservation = null;
  function windowsState() {
    const script = `
      $root=$env:DRIVEOS_NATIVE_REVEAL_ROOT; $rows=@(); $errors=@(); $total=0;
      $shell=New-Object -ComObject Shell.Application;
      foreach($window in $shell.Windows()) {
        $total++;
        try {
          $folder=[string]$window.Document.Folder.Self.Path;
          if($folder.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)) {
            $selected=@(); foreach($item in $window.Document.SelectedItems()) {$selected += [string]$item.Path};
            $rows += [pscustomobject]@{folder=$folder;location=[string]$window.LocationURL;title=[string]$window.LocationName;selected=$selected};
          }
        } catch { if($errors.Count -lt 8){$errors += $_.Exception.Message} }
      }
      $explorers=@(Get-Process -Name explorer -ErrorAction SilentlyContinue | Select-Object Id,SessionId);
      [pscustomobject]@{windows=$rows;totalWindows=$total;errors=$errors;explorers=$explorers;probeSession=(Get-Process -Id $PID).SessionId} | ConvertTo-Json -Depth 6 -Compress
    `;
    const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 10_000, windowsHide: true,
      env: { ...process.env, DRIVEOS_NATIVE_REVEAL_ROOT: fixture },
    }).trim();
    return (lastWindowsObservation = JSON.parse(output));
  }
  try {
    // The startup was disconnected, so changing this private profile cannot
    // start the background scheduler. Only explicit reveal identity is read.
    fs.writeFileSync(configPath, JSON.stringify({ ...config, convexUrl: backend, authToken: token, scanRoots: [media] }));
    const hook = await evaluate(`(() => {
      const electron = (typeof require === 'function' ? require : process.mainModule.require.bind(process.mainModule))('electron');
      const state = globalThis.__driveosNativeFolderGate = { answer: 1, confirmations: [], notifications: [], reveals: [], electron };
      state.originalDialog = electron.dialog.showMessageBox;
      state.originalReveal = electron.shell.showItemInFolder;
      electron.dialog.showMessageBox = async options => {
        if (options.title === 'Open file location') {
          state.confirmations.push({ defaultId: options.defaultId, cancelId: options.cancelId, buttons: options.buttons, detail: options.detail });
          return { response: state.answer, checkboxChecked: false };
        }
        if (options.title === 'File location unavailable') { state.notifications.push(options.message); return { response: 0 }; }
        return state.originalDialog.call(electron.dialog, options);
      };
      electron.shell.showItemInFolder = filename => { state.reveals.push(filename); return state.originalReveal.call(electron.shell, filename); };
      return { packaged: electron.app.isPackaged, executable: process.execPath, defaultHandler: electron.app.isDefaultProtocolClient('driveos') };
    })()`);
    installedHook = true;
    assert.equal(hook.packaged, true);
    assert.equal(path.resolve(hook.executable), path.resolve(executable));
    if (process.platform === "darwin") {
      // An extracted .app has not been copied into /Applications. Register its
      // declared Info.plist schemes in this disposable runner's LaunchServices.
      const appBundle = path.resolve(path.dirname(executable), "../..");
      run("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", ["-f", appBundle]);
      assert.equal(await evaluate("globalThis.__driveosNativeFolderGate.electron.app.setAsDefaultProtocolClient('driveos')"), true);
      assert.equal(await evaluate("globalThis.__driveosNativeFolderGate.electron.app.isDefaultProtocolClient('driveos')"), true);
    } else {
      assert.equal(hook.defaultHandler, true, "Packaged app startup must register its Windows protocol handler.");
      // Keep OS launches on the already-owned Chromium/user-data profile.
      const registered = await evaluate(`globalThis.__driveosNativeFolderGate.electron.app.setAsDefaultProtocolClient('driveos', process.execPath, [${JSON.stringify("--user-data-dir=" + profile)}])`);
      assert.equal(registered, true);
      assert.equal(await evaluate(`globalThis.__driveosNativeFolderGate.electron.app.isDefaultProtocolClient('driveos', process.execPath, [${JSON.stringify("--user-data-dir=" + profile)}])`), true);
    }
    async function dispatch(url) {
      if (process.platform === "darwin") run("open", [url]);
      else {
        // The URL is an environment value, never interpolated into shell code.
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Start-Process -FilePath $env:DRIVEOS_NATIVE_REVEAL_URL"], {
          encoding: "utf8", timeout: 20_000, windowsHide: true,
          env: { ...process.env, DRIVEOS_NATIVE_REVEAL_URL: url, DRIVEOS_AGENT_HOME: home },
        });
      }
    }
    async function snapshot() {
      return evaluate("JSON.parse(JSON.stringify({ confirmations: __driveosNativeFolderGate.confirmations, notifications: __driveosNativeFolderGate.notifications, reveals: __driveosNativeFolderGate.reveals }))");
    }
    async function until(predicate, description) {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) { const state = await snapshot(); if (predicate(state)) return state; await delay(100); }
      throw new Error("Native folder check timed out: " + description);
    }
    await dispatch(link("other-computer"));
    let state = await until(value => value.notifications.length === 1, "wrong-computer refusal through the registered OS scheme");
    assert.equal(state.confirmations.length, 0); assert.equal(state.reveals.length, 0);
    assert.match(state.notifications[0], /different computer or workspace/);
    await dispatch(link());
    state = await until(value => value.confirmations.length === 1, "Cancel response to an owned file");
    await delay(300); state = await snapshot();
    assert.equal(state.reveals.length, 0);
    assert.equal(state.confirmations[0].defaultId, 1); assert.equal(state.confirmations[0].cancelId, 1);
    assert.deepEqual(state.confirmations[0].buttons, ["Show in folder", "Cancel"]);
    if (process.platform === "win32") {
      // Hosted Windows can start without an initialized Explorer desktop. Open
      // only the owned folder (never /select or the file) to establish the real
      // Shell view, then clear its selection before the application's reveal.
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "(New-Object -ComObject Shell.Application).Open($env:DRIVEOS_NATIVE_REVEAL_DIRECTORY)"], {
        encoding: "utf8", timeout: 20_000, windowsHide: true,
        env: { ...process.env, DRIVEOS_NATIVE_REVEAL_DIRECTORY: media },
      });
      const readyUntil = Date.now() + 30_000;
      while (Date.now() < readyUntil && windowsState().windows.length === 0) await delay(250);
      assert.ok(lastWindowsObservation.windows.length > 0, "The hosted Windows GUI session must expose its owned Explorer folder.");
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
        $root=$env:DRIVEOS_NATIVE_REVEAL_ROOT;
        foreach($window in (New-Object -ComObject Shell.Application).Windows()) {
          try { if(([string]$window.Document.Folder.Self.Path).StartsWith($root,[StringComparison]::OrdinalIgnoreCase)) {
            foreach($item in @($window.Document.SelectedItems())) {$window.Document.SelectItem($item,0)}
          }} catch {}
        }`], {
        encoding: "utf8", timeout: 20_000, windowsHide: true,
        env: { ...process.env, DRIVEOS_NATIVE_REVEAL_ROOT: fixture },
      });
      assert.ok(windowsState().windows.every(window => window.selected.length === 0), "The Explorer precondition must not preselect the synthetic file.");
    }
    await evaluate("globalThis.__driveosNativeFolderGate.answer = 0");
    await dispatch(link());
    state = await until(value => value.reveals.length === 1, "approved native file-manager reveal");
    assert.equal(path.resolve(state.reveals[0]), path.resolve(fs.realpathSync(selected)));
    let observed = false;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !observed) {
      if (process.platform === "darwin") {
        try {
          const result = run("osascript", ["-e", 'tell application "Finder" to get POSIX path of ((item 1 of (get selection)) as alias)']);
          observed = fs.realpathSync(result) === fs.realpathSync(selected);
        } catch (error) {
          if (/not authorized|not permitted|-1743/i.test(String(error.stderr || error.message)))
            throw new Error("The hosted Mac cannot inspect Finder selection: native Automation permission is unavailable.");
          // Finder may still be opening the first window / selecting the item.
        }
      } else {
        const expectedFile = fs.statSync(selected, { bigint: true });
        observed = windowsState().windows.some(window => window.selected.some(candidate => {
          try {
            const canonical = fs.realpathSync(candidate), actualFile = fs.statSync(canonical, { bigint: true });
            return actualFile.isFile() && (canonical === fs.realpathSync(selected) ||
              (actualFile.ino > 0n && actualFile.dev === expectedFile.dev && actualFile.ino === expectedFile.ino));
          } catch { return false; }
        }));
      }
      if (!observed) await delay(250);
    }
    assert.equal(observed, true, "The native file manager must select the synthetic file; dispatch alone is not success.");
    assert.equal(fs.readFileSync(selected, "utf8"), bytes);
    assert.equal(calls.length, 4, "Wrong-owner and Cancel use one identity read each; approval verifies twice.");
    assert.ok(calls.every(call => call.path === "/api/agentIdentity" && call.authorized && call.body === "{}"));
    const proof = { status: "passed", platform, packagedApplication: true, nativeProtocolDispatch: true,
      nativeFileManagerSelectedSyntheticFile: true, confirmation: "automated owned main-process response; Cancel default checked",
      checks: ["registered native protocol", "wrong computer refused", "Cancel leaves files untouched", "approval rechecks live identity", "real Finder/File Explorer selection", "synthetic content unchanged"], identityReads: calls.length };
    fs.writeFileSync(path.join(evidence, "native-folder-reveal.json"), JSON.stringify(proof, null, 2) + "\n");
    console.log("Native packaged folder reveal passed: " + JSON.stringify(proof));
    return proof;
  } catch (error) {
    if (process.platform === "win32") {
      try { windowsState(); } catch (probeError) { lastWindowsObservation = { probeError: String(probeError.message) }; }
      const diagnostic = { platform, expectedSyntheticFile: selected, observation: lastWindowsObservation };
      fs.writeFileSync(path.join(evidence, "native-folder-reveal-failure.json"), JSON.stringify(diagnostic, null, 2) + "\n");
      console.error("Native folder diagnostic: " + JSON.stringify(diagnostic));
    }
    throw error;
  } finally {
    if (installedHook) {
      await evaluate("(() => {const s=globalThis.__driveosNativeFolderGate; s.electron.dialog.showMessageBox=s.originalDialog; s.electron.shell.showItemInFolder=s.originalReveal; delete globalThis.__driveosNativeFolderGate;})()").catch(() => {});
    }
    fs.writeFileSync(configPath, originalConfig);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
