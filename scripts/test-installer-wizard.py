"""pywinauto NSIS wizard check, exits on the user selection page without installing."""
import json
import sys
import time
from pathlib import Path
from pywinauto.application import Application

installer = Path(sys.argv[1]).resolve(strict=True)
app = Application(backend="win32").start(f'"{installer}"', wait_for_idle=False)
try:
    wizard = app.window(class_name="#32770")
    wizard.wait("visible enabled", timeout=15)
    controls = {c.control_id(): c for c in wizard.descendants() if c.is_visible()}
    assert "Lingxi AGI" in wizard.window_text()
    assert controls[1201].is_enabled() and controls[1202].is_enabled()
    assert controls[1].is_enabled() and controls[2].is_enabled()
    print(json.dumps({"version": controls[1256].window_text().strip(),
                      "existing_install": 1203 in controls and bool(controls[1203].window_text().strip()),
                      "scope_choices": 2, "install_clicked": False}))
    controls[2].click()
    for _ in range(25):
        time.sleep(0.2)
        if not app.is_process_running():
            break
        for dialog in app.windows():
            if dialog.handle != wizard.handle:
                for button in dialog.children(class_name="Button"):
                    if button.control_id() == 6 and button.is_visible():
                        button.click()
    assert not app.is_process_running(), "Cancel did not close setup"
    print("PASS: cancel closed installer")
finally:
    if app.is_process_running():
        app.kill()
