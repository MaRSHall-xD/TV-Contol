'use strict';

const { execFile, spawn } = require('child_process');

class Adb {
  constructor(adbPath, serial) {
    this.adbPath = adbPath;
    this.serial = serial;
  }

  _args(args, withSerial = true) {
    return withSerial ? ['-s', this.serial, ...args] : args;
  }

  run(args, opts = {}) {
    const { timeout = 20000, maxBuffer = 32 * 1024 * 1024, withSerial = true } = opts;
    return new Promise((resolve) => {
      execFile(
        this.adbPath,
        this._args(args, withSerial),
        { timeout, maxBuffer, windowsHide: true },
        (err, stdout, stderr) => {
          const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
          resolve({
            ok: !err,
            code,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            error: err ? err.message : '',
          });
        }
      );
    });
  }

  shell(cmd, opts = {}) {
    return this.run(['shell', cmd], opts);
  }

  execOut(args, opts = {}) {
    const { timeout = 30000, maxBuffer = 64 * 1024 * 1024 } = opts;
    return new Promise((resolve, reject) => {
      const child = spawn(this.adbPath, this._args(['exec-out', ...args]), { windowsHide: true });
      const chunks = [];
      let total = 0;
      let err = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        reject(new Error('adb exec-out timed out'));
      }, timeout);
      child.stdout.on('data', (d) => {
        total += d.length;
        if (total <= maxBuffer) chunks.push(d);
      });
      child.stderr.on('data', (d) => { err += d.toString(); });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(chunks));
        else reject(new Error(err || `adb exec-out exited with code ${code}`));
      });
    });
  }

  static _simple(adbPath, args, timeout = 15000) {
    return new Promise((resolve) => {
      execFile(adbPath, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err ? err.message : '',
        });
      });
    });
  }

  static connect(adbPath, addr) {
    return Adb._simple(adbPath, ['connect', addr]);
  }

  static disconnect(adbPath, addr) {
    return Adb._simple(adbPath, ['disconnect', addr]);
  }

  static async devices(adbPath) {
    const r = await Adb._simple(adbPath, ['devices', '-l']);
    const list = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2 && parts[0].includes(':') && !/^List/.test(line)) {
        list.push({ serial: parts[0], state: parts[1] });
      }
    }
    return list;
  }
}

module.exports = { Adb };
