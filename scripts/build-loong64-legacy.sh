#!/bin/sh
# 在 loongarch64「旧世界」容器里（glibc 2.28，麒麟 V10 SP3 / Loongnix 20.x，ABI 1.0）原生编译 `.node`。
#
# 为什么不能直接用官方 rustup：官方 loongarch64 std 的基线是 glibc 2.36，
# 在 2.28 的机器上加载 .node 会报 `GLIBC_2.36 not found`。
# 必须用龙芯自己的 rustup 源（rust-lang.loongnix.cn），它分发的 std 是按旧世界 ABI 编译的。
#
# 该脚本在容器内以 POSIX sh 运行，由 .github/workflows/node-addon.yml 的
# build-linux-loong64-legacy job 调用；也可在本机 loongarch64 机器上直接执行。
set -eu

echo "== 环境 =="
. /etc/os-release 2>/dev/null || true
echo "OS: ${PRETTY_NAME:-unknown}"
(ldd --version 2>/dev/null | head -1) || echo "ldd: 未知"
(cc --version 2>/dev/null | head -1) || echo "cc: 缺失"
(ld --version 2>/dev/null | head -1) || echo "ld: 缺失"

CARGO_HOME="${CARGO_HOME:-/root/.cargo}"
RUSTUP_HOME="${RUSTUP_HOME:-/root/.rustup}"
export CARGO_HOME RUSTUP_HOME

# 1) 基础依赖。旧世界镜像的官方源可能已 EOL，装不上时不要直接失败：
#    gcc/binutils 若镜像自带就够用（本 crate 没有 C 依赖，cc 只当链接器驱动）。
if [ ! -x "$(command -v cc || echo /nonexistent)" ]; then
  echo "== 安装 gcc/binutils =="
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update || true
    # QEMU 用户态模拟下 dpkg 的 pty 进度上报会卡进
    # "select() returned error: Invalid argument" 死循环（一次能刷出 190MB 日志），
    # Dpkg::Use-Pty=0 关掉 pty 即可；外面再套 timeout，防止把 job 预算耗在刷屏上。
    timeout 1800 env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      -o Dpkg::Use-Pty=0 \
      -o "Dpkg::Options::=--force-confdef" \
      -o "Dpkg::Options::=--force-confold" \
      gcc binutils libc6-dev || {
        echo "::error::无法安装 gcc/binutils（旧世界镜像源不可用，或 QEMU + dpkg 冲突），详见日志"
        exit 1
      }
  fi
fi

# 缺 cc 时 Rust 链接一定失败，早失败早排查。
if ! command -v cc >/dev/null 2>&1; then
  echo "::error::容器里仍然没有 cc，无法链接 loongarch64 产物"
  exit 1
fi

# 2) 龙芯 Rust（旧世界 / ABI 1.0）。绝对不要用 https://sh.rustup.rs。
if [ ! -x "$CARGO_HOME/bin/cargo" ]; then
  echo "== 安装龙芯 Rust 工具链 =="
  curl --proto '=https' --tlsv1.2 -sSf https://rust-lang.loongnix.cn/rustup-init.sh \
    | sh -s -- -y --no-modify-path --profile minimal
fi
PATH="$CARGO_HOME/bin:$PATH"
export PATH
rustc -vV
cargo -V

# 3) 原生编译（容器本身就是 loongarch64，不需要 --target）。
#    只建 rustpin-napi：桌面 App 的 Slint 前端不参与 .node 产物。
echo "== 构建 rustpin-napi =="
cargo build --profile node-release -p rustpin-napi --locked

SO="${CARGO_TARGET_DIR:-target}/node-release/librustpin_napi.so"
ls -l "$SO"

echo "== 产物 libc 需求 =="
readelf -W --version-info "$SO" | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -5
