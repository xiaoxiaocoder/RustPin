'use strict';

/**
 * 桩 `rustpin.exe`：模拟「PNG 已写好，但进程还要磨几秒才退出」的收尾行为，
 * 用来证明主窗口的恢复不依赖子进程退出。
 *
 * 为什么需要桩：
 *   真实 rustpin.exe 关掉蒙层后要释放渲染设备，实测 3~15 秒才 exit，
 *   且退出码偶尔是 2170（STATUS_STACK_BUFFER_OVERRUN）。
 *   这种不确定性没法在 CI 里稳定复现，所以用一个行为确定的桩进程替代。
 *
 * 只在 Windows 上可用（用系统自带的 csc.exe 现编一个几 KB 的 exe），
 * 没有 csc 的环境返回 null，调用方应当 skip。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 2x2 红/绿/蓝/白 PNG，读 IHDR 应得 2x2
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAATSURBVBhXY/jPAEQgCKSB4P9/AEnICfeLNSx/AAAAAElFTkSuQmCC';

const SOURCE = `
using System;
using System.IO;
using System.Threading;

internal static class StubOverlay
{
    private static void Main(string[] args)
    {
        string output = null;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--output" && i + 1 < args.Length) output = args[i + 1];
            else if (args[i].StartsWith("--output=")) output = args[i].Substring("--output=".Length);
        }
        if (output == null)
        {
            Console.Error.WriteLine("stub-overlay: missing --output");
            Environment.Exit(2);
        }
        File.WriteAllBytes(output, Convert.FromBase64String("${PNG_BASE64}"));
        // 关键：模拟真实 rustpin.exe 的慢收尾——图已经写出去了，进程还赖着不走。
        Thread.Sleep(5000);
        Environment.Exit(0);
    }
}
`;

function findCsc() {
  const win = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/**
 * 编译桩 exe，返回绝对路径；不支持的环境返回 null。
 * 结果缓存在 os.tmpdir()/rustpin-stub/ 下，同一个机器重复跑不会重复编译。
 */
function buildStubOverlay() {
  if (process.platform !== 'win32') return null;
  const csc = findCsc();
  if (!csc) return null;

  const dir = path.join(os.tmpdir(), 'rustpin-stub');
  fs.mkdirSync(dir, { recursive: true });
  const csPath = path.join(dir, 'StubOverlay.cs');
  const exePath = path.join(dir, 'rustpin-stub.exe');
  fs.writeFileSync(csPath, SOURCE, 'utf8');

  const fresh = fs.existsSync(exePath) && fs.statSync(exePath).size > 0;
  if (!fresh) {
    execFileSync(csc, ['/nologo', '/target:exe', `/out:${exePath}`, csPath], {
      stdio: 'pipe',
      windowsHide: true,
    });
  }
  return fs.existsSync(exePath) ? exePath : null;
}

module.exports = { buildStubOverlay, PNG_BASE64 };
