// Use Electron with a temporary browser profile to exercise the offline self-test guide.
const path = require('node:path'),
  fs = require('node:fs'),
  os = require('node:os'),
  assert = require('node:assert/strict');
if (!process.versions.electron) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-guide-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  let status;
  try {
    status = require('node:child_process').spawnSync(require('electron'), [__filename, '--user-data-dir=' + folder], {
      stdio: 'inherit',
      windowsHide: true,
      env,
      timeout: 20000,
    }).status;
  } finally {
    fs.rmSync(folder, { force: true, recursive: true, maxRetries: 4 });
  }
  process.exit(status ?? 1);
}
const { app, BrowserWindow } = require('electron');
app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({
      width: 1160,
      height: 900,
      show: false,
      autoHideMenuBar: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    const file = path.resolve('docs/reports/v041/灵犀自测.html');
    const js = (text) => win.webContents.executeJavaScript(text);
    const shot = async (name) => {
      await new Promise((r) => setTimeout(r, 170));
      fs.writeFileSync(
        path.resolve('node_modules/.cache/lingxi-shot/' + name + '.png'),
        (await win.webContents.capturePage()).toPNG(),
      );
    };
    fs.mkdirSync(path.resolve('node_modules/.cache/lingxi-shot'), { recursive: true });
    await win.loadFile(file);
    win.showInactive();
    assert.equal(await js('document.querySelectorAll("nav #steps button").length'), 10);
    await shot('guide-wide');
    for (let i = 0; i < 10; i++) {
      assert.equal(
        await js(
          'Promise.all(Array.from(document.images,img=>img.decode())).then(()=>document.querySelector("#steps [aria-current=true]").textContent)',
        ),
        await js('document.querySelectorAll("#steps button")[' + i + '].textContent'),
      );
      assert.equal(await js('document.documentElement.scrollWidth<=innerWidth'), true);
      if (i === 3)
        assert.equal(await js('document.getElementById("code").textContent'), path.resolve('output/灵犀自测'));
      if (i === 4) await shot('guide-command');
      await js('document.getElementById("' + (i === 3 ? 'review' : 'next') + '").click()');
    }
    await win.loadFile(file);
    assert.equal(await js('document.getElementById("progress").value'), 9);
    assert.equal(await js('document.querySelectorAll(".issue").length'), 1);
    await js('document.querySelector(".issue").click(); document.querySelector("#next").click()');
    assert.equal(await js('document.getElementById("progress").value'), 10);
    win.setSize(420, 820);
    await shot('guide-narrow');
    assert.equal(await js('document.documentElement.scrollWidth<=innerWidth'), true);
    console.log('PASS 10 steps, screenshots, sample path, reload, mark for retest, fill, wide and narrow');
    win.destroy();
    app.quit();
  })
  .catch((err) => {
    console.error(err);
    app.exit(1);
  });
