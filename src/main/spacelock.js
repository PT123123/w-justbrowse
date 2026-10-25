'use strict';
/**
 * 独立空间进入前的验证锁 —— 对应 Android 的 SpaceControllerImpl（应用内 PIN）+ PasswordAuthActivity（系统验证）。
 *
 * PIN：随机 16B 盐 + PBKDF2-HMAC-SHA256（210000 轮、32B 派生密钥），参数与 Android
 * `PBEKeySpec(pin, salt, 210_000, 256)` 一致；口令明文只在本次调用里经过，永不落盘，
 * 比对走 crypto.timingSafeEqual。
 *
 * Windows Hello：Electron 本身调不到 WinRT，用 PowerShell 桥请求 UserConsentVerifier。
 * 验证次序照 Android「系统验证优先、应用内 PIN 兜底」；Hello 任何失败（不可用、取消、
 * 超时、桥本身跑不起来）一律回落到 PIN，绝不因为识别层出问题把人锁在门外。
 *
 * 与 Android 相同的三条：每次进独立空间都要验证（不留会话缓存）、冷启动回主空间、
 * 切回主空间不验证。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const MIN_PIN_LENGTH = 4;            // 与 Android BrowserViewModel.setupPrivatePin 同
const PBKDF2_ITERATIONS = 210_000;
const KEY_LENGTH = 32;               // 256 bit
const SALT_LENGTH = 16;

/**
 * 进独立空间的两档方式：
 *  FOLLOW_LOGIN 跟随 Windows 登录 —— 不再要第二个口令，独立空间的数据本身被 DPAPI 钥匙绑住；
 *  PIN 应用内口令 —— 别人用你登录着的会话也进不去。
 * 从 PIN 降到 FOLLOW_LOGIN 必须先证明知道 PIN（否则当面一改设置就等于绕锁）。
 */
const MODE_FOLLOW_LOGIN = 'FOLLOW_LOGIN';
const MODE_PIN = 'PIN';

/** Hello 可用性查询默认缓存这么久（ ms ）；设置页改动或主动重试可强刷 */
const HELLO_CACHE_MS = 60_000;
/** 留给用户完成 Hello 的时间，超时算取消 */
const HELLO_USER_TIMEOUT_MS = 60_000;

/** PS 单引号字面量（我们自己的固定文案，不走用户输入；单引号内反引号不会被转义） */
const psStr = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** 反射拿 AsTask 的那一步在 PS 5.1 上只能这么写；注意双引号会把 `1 当转义序列 */
const PS_AS_TASK = [
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  "$asTask=([System.WindowsRuntimeSystemExtensions].GetMethods()|Where-Object{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'})[0]",
  '$a=[Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]',
  '$t=[System.Type]::GetType($a.AssemblyQualifiedName)',
].join('\n');

const HELLO_AVAIL_PS = [
  '$ErrorActionPreference="Stop"',
  PS_AS_TASK,
  "$op=$t.GetMethod('CheckAvailabilityAsync').Invoke($null,@())",
  '$task=$asTask.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]).Invoke($null,@($op))',
  'if(-not $task.Wait(8000)){Write-Output "AVAIL=BridgeTimeout";exit}',
  'Write-Output ("AVAIL="+$task.Result)',
].join('\n');

const HELLO_VERIFY_PS = (message) => [
  '$ErrorActionPreference="Stop"',
  PS_AS_TASK,
  `$msg=${psStr(message)}`,
  "$op=$t.GetMethod('RequestVerificationAsync').Invoke($null,@([string]$msg))",
  '$task=$asTask.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult]).Invoke($null,@($op))',
  `if(-not $task.Wait(${Math.round(HELLO_USER_TIMEOUT_MS / 1000)})){Write-Output "RESULT=BridgeTimeout";exit}`,
  'Write-Output ("RESULT="+$task.Result)',
].join('\n');

/** WinRT 返回的状态 → 给人看的一句话（说清「为什么不能用」，方便自己配好） */
const AVAIL_REASON = {
  DisabledByPolicy: '组策略里禁用了 Windows Hello 一致性与验证',
  NotConfiguredForUser: '当前账户还没设置 Windows Hello PIN 或指纹',
  DeviceNotPresent: '这台电脑没有可用的识别设备（摄像头/指纹）',
  Busy: 'Windows Hello 正被其他程序占用，稍后再试',
  SecurityDeviceLocked: '安全设备暂时锁定，请稍后再试',
  NoUserPresent: '当前没有登录用户',
  UnauthorizedApplication: '当前程序没有调用 Windows Hello 的权限',
  DisabledByGroupPolicy: '组策略里禁用了 Windows Hello 一致性与验证',
  BridgeTimeout: '识别服务没有响应',
  BridgeFailed: '识别服务调用失败',
};

function reasonFor(state) {
  return AVAIL_REASON[state] || `Windows Hello 当前不可用（状态：${state}）`;
}

function derive(pin, salt) {
  return new Promise((resolve, reject) => {
    // 21 万轮会占住主进程几百毫秒，绝不能同步跑
    crypto.pbkdf2(pin, salt, PBKDF2_ITERATIONS, KEY_LENGTH, 'sha256', (err, buf) => {
      if (err) reject(err); else resolve(buf);
    });
  });
}

function runPowerShell(script, timeoutMs) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => resolve({
        stdout: String(stdout || ''),
        stderr: String(stderr || err?.message || '').replace(/\r?\n/g, ' ').slice(0, 180),
      })
    );
  });
}

class SpaceLock {
  /**
   * @param {string} dir 资料目录
   * @param {{usable?:boolean, source?:string, error?:string}|null} keyRing
   *   DPAPI 主密钥的状态；「跟随 Windows 登录」这一档能不能用由它决定。没传（老调用方/测试）当可用。
   */
  constructor(dir, keyRing = null) {
    this.file = path.join(dir, 'space-lock.json');
    this.keyRing = keyRing;
    this.data = {
      mode: MODE_FOLLOW_LOGIN,
      privateConfigured: false,
      pinHash: null,
      pinSalt: null,
      helloEnabled: true,
    };
    let saved = null;
    try {
      if (fs.existsSync(this.file)) {
        saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        this.data = { ...this.data, ...saved };
      }
    } catch (e) {
      console.error('[space-lock] 读取失败，按未设置处理:', e.message);
    }
    // 老文件里没有 mode 字段：设过 PIN 的一律按 PIN 档，绝不静默降级成「不问就进」
    // （必须看原始文件有没有这个键 —— 默认值会把「缺失」遮成 FOLLOW_LOGIN）
    this.data.mode = saved && (saved.mode === MODE_PIN || saved.mode === MODE_FOLLOW_LOGIN)
      ? saved.mode
      : (this.privateConfigured ? MODE_PIN : MODE_FOLLOW_LOGIN);
    this.hello = { state: 'unknown', available: false, reason: '还没查询', checkedAt: 0 };
  }

  save() {
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      console.error('[space-lock] 写入失败:', e.message);
    }
  }

  get privateConfigured() {
    return !!this.data.privateConfigured && !!this.data.pinHash && !!this.data.pinSalt;
  }

  /** 界面据此决定弹哪种对话框 */
  status() {
    return {
      mode: this.data.mode,
      privateConfigured: this.privateConfigured,
      /** 「跟随 Windows 登录」这档在本机是否真能兑现（DPAPI 主密钥取不取得到） */
      followLoginUsable: this.followLoginUsable,
      keySource: this.keyRing ? this.keyRing.source : 'unknown',
      keyError: this.keyRing ? this.keyRing.error || null : null,
      helloEnabled: this.data.helloEnabled !== false,
      hello: { ...this.hello },
      minPinLength: MIN_PIN_LENGTH,
    };
  }

  get followLoginUsable() {
    return !this.keyRing || !!this.keyRing.usable;
  }

  setHelloEnabled(enabled) {
    this.data.helloEnabled = !!enabled;
    this.save();
    this.hello = { state: 'unknown', available: false, reason: '还没查询', checkedAt: 0 };
  }

  /** 设/改 PIN：已经有 PIN 时必须先证明知道旧的，否则改 PIN 就是绕锁的后门 */
  async setPin(pin, currentPin = null) {
    if (this.privateConfigured && !(await this.verifyPin(currentPin))) {
      return { ok: false, error: '原 PIN 错误，请重试' };
    }
    const value = String(pin ?? '');
    if (value.length < MIN_PIN_LENGTH) return { ok: false, error: `PIN 至少 ${MIN_PIN_LENGTH} 位` };
    const salt = crypto.randomBytes(SALT_LENGTH);
    this.data.pinSalt = salt.toString('base64');
    this.data.pinHash = (await derive(value, salt)).toString('base64');
    this.data.privateConfigured = true;
    this.data.mode = MODE_PIN;
    this.save();
    return { ok: true };
  }

  async verifyPin(pin) {
    if (!this.privateConfigured) return false;
    const salt = Buffer.from(this.data.pinSalt, 'base64');
    const expected = Buffer.from(this.data.pinHash, 'base64');
    const actual = await derive(String(pin ?? ''), salt);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  /** 关掉 PIN 锁：必须先证明知道现在的 PIN；关完就落到「跟随 Windows 登录」这档 */
  async removePin(pin) {
    if (!this.privateConfigured) {
      this.data.mode = MODE_FOLLOW_LOGIN;
      this.save();
      return { ok: true };
    }
    if (!(await this.verifyPin(pin))) return { ok: false, error: 'PIN 错误，请重试' };
    this.data = { ...this.data, privateConfigured: false, pinHash: null, pinSalt: null, mode: MODE_FOLLOW_LOGIN };
    this.save();
    return { ok: true };
  }

  /** 查 Hello 可用性；结果缓存 HELLO_CACHE_MS，失败只说明「用不了」，不影响 PIN 路径 */
  async checkHello(force = false) {
    if (!force && this._pending) return this._pending;
    if (!this._pending) {
      this._pending = this.doCheckHello(force).finally(() => { this._pending = null; });
    }
    return this._pending;
  }

  /** 界面第一次问锁状态时不能拿到「还没查询」，所以这里保证至少查过一次 */
  ensureHello() {
    return this.hello.state === 'unknown' ? this.checkHello() : Promise.resolve(this.hello);
  }

  async doCheckHello(force) {
    if (!this.data.helloEnabled) {
      this.hello = { state: 'off', available: false, reason: '设置里没开启 Windows Hello 验证', checkedAt: Date.now() };
      return this.hello;
    }
    if (!force && this.hello.checkedAt && Date.now() - this.hello.checkedAt < HELLO_CACHE_MS) return this.hello;
    if (process.platform !== 'win32') {
      this.hello = { state: 'unsupported', available: false, reason: '这个平台的识别锁暂不支持', checkedAt: Date.now() };
      return this.hello;
    }
    const r = await runPowerShell(HELLO_AVAIL_PS, 12_000);
    const m = /AVAIL=(\S+)/.exec(r.stdout);
    const state = m ? m[1] : 'BridgeFailed';
    this.hello = {
      state,
      available: state === 'Available',
      reason: state === 'Available' ? 'Windows Hello 可用' : reasonFor(state),
      detail: m ? null : r.stderr,
      checkedAt: Date.now(),
    };
    return this.hello;
  }

  /** 真的请求一次系统验证：结果里带人话原因，供界面决定回落到 PIN */
  async requestHello(message) {
    const avail = await this.checkHello(true);
    if (!avail.available) return { ok: false, state: avail.state, error: avail.reason };
    const r = await runPowerShell(HELLO_VERIFY_PS(message), HELLO_USER_TIMEOUT_MS + 15_000);
    const m = /RESULT=(\S+)/.exec(r.stdout);
    const state = m ? m[1] : 'BridgeFailed';
    const verified = state === 'Verified' || state === 'PreviouslyVerified';
    if (verified) return { ok: true, state };
    if (state === 'Canceled') return { ok: false, state, error: '验证已取消' };
    if (state === 'RetriesExhausted') return { ok: false, state, error: '识别尝试次数用完，请改用 PIN' };
    return { ok: false, state, error: reasonFor(state) };
  }

  /**
   * 进入独立空间唯一入口：只认这一次交上来的凭证，不留会话状态。
   * @param {{pin?: string, viaHello?: boolean}} credential
   */
  async unlock(credential = {}) {
    // 「跟随 Windows 登录」档：不交凭证就能进，闸门是 DPAPI 主密钥在不在（= 这个 Windows 账户登着没）
    if (this.data.mode === MODE_FOLLOW_LOGIN && credential.pin == null && !credential.viaHello) {
      return this.followLoginUsable
        ? { ok: true, via: MODE_FOLLOW_LOGIN }
        : { ok: false, error: '这台机器的 Windows 登录钥匙取不到，请改用 PIN', needPin: !this.privateConfigured };
    }
    if (credential.viaHello) {
      const r = await this.requestHello('进入 JustBrowse 独立空间');
      if (!r.ok) return { ok: false, error: r.error, helloFailed: true, needPin: !this.privateConfigured };
      return { ok: true };
    }
    if (credential.pin != null) {
      const ok = await this.verifyPin(credential.pin);
      return ok
        ? { ok: true }
        : { ok: false, error: this.privateConfigured ? 'PIN 错误，请重试' : `PIN 至少 ${MIN_PIN_LENGTH} 位`, needSetup: !this.privateConfigured };
    }
    return { ok: false, error: '需要验证身份', needPin: true };
  }
}

module.exports = { SpaceLock, MIN_PIN_LENGTH, PBKDF2_ITERATIONS, derive, MODE_FOLLOW_LOGIN, MODE_PIN };
