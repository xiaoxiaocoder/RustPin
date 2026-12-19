# 交叉编译与多架构构建

本文件说明如何为本机之外的平台产出 `rustpin.*.node`，以及 CI 里那些「非标准」配置的原因。

## 1. 常用命令

```bash
# Windows x64（需要 Windows 主机或 llvm-mingw，MSVC 目标无法在 Linux 上链接）
cargo build --profile node-release -p rustpin-napi --target x86_64-pc-windows-msvc

# macOS（需要 macOS 主机 + Xcode Command Line Tools）
# 最低支持 macOS 12（Monterey），务必带上部署目标，否则默认值随工具链漂移
MACOSX_DEPLOYMENT_TARGET=12.0 \
  cargo build --profile node-release -p rustpin-napi --target aarch64-apple-darwin
MACOSX_DEPLOYMENT_TARGET=12.0 \
  cargo build --profile node-release -p rustpin-napi --target x86_64-apple-darwin

# Linux x64 / arm64
cargo build --profile node-release -p rustpin-napi --target x86_64-unknown-linux-gnu
cargo build --profile node-release -p rustpin-napi --target aarch64-unknown-linux-gnu

# 龙芯 loongarch64 —— 宿主机需要 zig（cargo-zigbuild 当链接器），见第 5 节
cargo zigbuild --profile node-release -p rustpin-napi \
  --target loongarch64-unknown-linux-gnu.2.36

# mips64el（Tier 3，需要 nightly + rust-src）
cargo +nightly zigbuild --profile node-release -p rustpin-napi \
  --target mips64el-unknown-linux-gnuabi64.2.23 -Z build-std=std,panic_abort

# 不想装 zig 的话，用系统交叉 gcc 也可以（但 glibc 基线由工具链 sysroot 决定）
cargo build --profile node-release -p rustpin-napi --target loongarch64-unknown-linux-gnu
cargo +nightly build --profile node-release -p rustpin-napi \
  --target mips64el-unknown-linux-gnuabi64 -Z build-std=std,panic_abort
```

打包（改名 + 生成 sha256）：

```bash
node scripts/package-native.mjs --target x86_64-unknown-linux-gnu --suffix linux-x64-gnu
```

> 不要用 `release` profile 打 `.node`：仓库的 `release` 设了 `panic = "abort"`，
> 一旦 Rust 侧 panic 会直接带走整个 Electron 进程。`node-release` 覆盖为 `unwind`，
> napi-rs 才能把 panic 转成 JS 异常。

## 2. 为什么 Windows 用 Rust 1.77.2

| 约束 | 说明 |
| --- | --- |
| Windows 7 支持 | Rust 1.78 起 `std` 要求 Windows 10，1.77.2 是最后一个能在 Win7 运行的版本 |
| 代码 MSRV | `slice::as_chunks`（1.88）已从 `rustpin-core`、`rustpin-capture` 中移除，改用 `chunks_exact` |
| lockfile | cargo 1.77 只认 `Cargo.lock` v3；CI 在构建前会把 `version = 4` 改回 3 |
| 依赖钉版 | `napi-build` 固定在 2.1.3（2.1.6+ 要求 1.80），`unicode-segmentation` 固定 1.12 |

这些是**只对 Win7 产物**生效的妥协；桌面 App 仍然用最新 stable，不受影响。

## 3. macOS 最低版本（12 / Monterey）

`.node` 与桌面程序不同：它是被宿主 Electron 直接 `dlopen` 的动态库，加载阶段就会校验
`LC_BUILD_VERSION` 的 `minos`。rustc 的默认部署目标是 **x86_64 = 10.12、aarch64 = 11.0**，
一旦宿主机的系统版本低于该值，Node 会直接报
`dlopen ... mach-o file, but is an incompatible architecture` 或进程秒退。

因此构建时必须显式指定：

```bash
export MACOSX_DEPLOYMENT_TARGET=12.0
```

- CI 的 macOS job 在 `env` 里钉住了 12.0，并在打包后用 `otool -l` 校验 `minos == 12.0`；
- `examples/electron/scripts/build-native.mjs` 在 macOS 上会自动补这个变量；
- 目标系统低于 12 时只能放弃 arm64（Apple Silicon 最低就是 11，且 12 以下已停止安全更新）。

### CI 里 darwin 默认不构建

`.github/workflows/node-addon.yml` 的 `build-macos` 带了 `if: vars.RUSTPIN_BUILD_MACOS == 'true'`。
原因是当前仓库账号申请不到 Github 托管的 macOS runner：job 要么 0 步直接 `cancelled`，
要么一直 `queued` 把整条流水线卡住。开启方式二选一：

1. **自建 Mac runner**（推荐，稳定且能跑真机截图测试）：在 Mac 上
   `./config.sh --labels self-hosted,macOS,ARM64`，然后把 matrix 的 `os` 改成
   `[self-hosted, macOS, ARM64]`；
2. 直接用托管 runner，碰运气排队。注意镜像退役节奏：
   `macos-12` 已于 2024 年下线，`macos-13` 2025-12-04 退役，`macos-14` 2026-11-02 下线；
   现阶段可用的是 `macos-15-intel`（x64，保留到 2027-08）与 `macos-15` / `macos-26`（arm64）。
   构建机系统版本与产物最低系统无关——`MACOSX_DEPLOYMENT_TARGET=12.0` 在 macOS 15 的 SDK 上照常可用。

开启后在 Settings → Variables 里加 `RUSTPIN_BUILD_MACOS=true`，release 时 `rustpin.darwin-*.node`
会一起上传；缺哪个架构，release 步骤会打 `::warning::`。

## 4. glibc 基线

信创终端（麒麟 V10、统信 UOS）普遍是 glibc 2.28 ~ 2.31，而 Ubuntu 22.04 是 2.35。
CI 的 Linux job 因此在 `rust:bullseye`（Debian 11，glibc 2.31）容器里构建：

```yaml
container: rust:bullseye
```

### 实测结论：硬性要求只有 glibc ≥ 2.17

`rustpin.linux-x64-gnu.node` 里带高版本号的符号全是 **弱符号**，加载到老系统会自动降级，
真正强依赖最高只到 `GLIBC_2.17`：

```
$ objdump -T rustpin.linux-x64-gnu.node | grep -E 'GLIBC_2\.(1[7-9]|2[0-9])'
DF clock_gettime          (GLIBC_2.17)   ← 唯一的强依赖
w  __cxa_thread_atexit_impl(GLIBC_2.18)
w  getrandom              (GLIBC_2.25)
w  statx                  (GLIBC_2.28)
w  gettid                 (GLIBC_2.30)
```

所以在麒麟 V10（2.28）、UOS 20（2.31）上可以直接用 bullseye 产物，不必重新编译。
`objdump -T <file> | grep -o 'GLIBC_[0-9.]*' | sort -uV` 只列出「出现过的版本」，
看到 2.30 不要慌，要看绑定类型（第二列的 `w`）。

只有目标机 glibc < 2.17（CentOS 7 是 2.17，刚好够）时才需要更老的构建环境。

## 5. 信创架构（loongarch64 / mips64el）

这两个架构 GitHub 托管的 runner 都没有，但**不一定要自建机器**：本项目在 Linux 上的采集后端是
纯 Rust 的 `x11rb`，没有任何 C 依赖，所以用 `cargo-zigbuild` 在 x86_64 上交叉就能出 `.node`。
CI 里的 `build-linux-xinchuang` job 就是这么跑的。

```bash
cargo install cargo-zigbuild        # 或 taiki-e/install-action
# zig 自带各版本的 glibc 桩库，省掉自己维护 sysroot
cargo zigbuild --profile node-release -p rustpin-napi \
  --target loongarch64-unknown-linux-gnu.2.36
cargo +nightly zigbuild --profile node-release -p rustpin-napi \
  --target mips64el-unknown-linux-gnuabi64.2.23 -Z build-std=std,panic_abort
```

### glibc 基线的真实下限由架构决定

| 架构 | zig 能提供的最低 glibc | 本项目选定 | 说明 |
| --- | --- | --- | --- |
| x86_64 / aarch64 | 2.2.5 起全都有 | 用 bullseye 容器（2.31），产物实际只要求 2.17 | 不需要 zigbuild |
| loongarch64（新世界） | **2.36** | 2.36 | 上游 glibc 从 2.36 才加入 LoongArch，问 2.28/2.23 会被 zig 拒绝 |
| mips64el | 2.23 可用（更低未测） | 2.23 | 产物实际只引用到 `GLIBC_2.18` |

loongarch64 问 2.28 时 zig 的报错是明确的：

```
error: unable to provide libc for target "loongarch64-linux.5.19...7.2-gnu.2.28"
info: zig can provide libc for related target loongarch64-linux.5.19.0-gnu.2.36
```

**所以龙芯要分清两类机器**：

- **新世界**（glibc ≥ 2.36：Loongnix 2023+、Debian loong64、openEuler 24+）→ 用 zigbuild 的 2.36 产物
  `rustpin.linux-loong64-gnu.node`，上面的交叉命令直接出；
- **旧世界**（glibc 2.28，ABI 1.0：麒麟 V10 SP3 2403、Loongnix 20.x）→ 2.36 产物会报
  `GLIBC_2.36 not found`，需要单独一份 `rustpin.linux-loong64-legacy-gnu.node`，见下一节。

两个产物**不能互换**：旧世界是 La64 ABI 1.0 + 2.28 的符号版本表，新世界把 ABI 和 libc 都换过一轮。

另外，验证基线时要做**完整链接**再探一次，`zig cc -target ... -c` 只会给出假阳性：

```bash
echo 'int f(void){return 1;}' > /tmp/probe.c
zig cc -target loongarch64-linux-gnu.2.28 /tmp/probe.c -o /tmp/probe   # 这里才会报错
```

### 旧世界产物（glibc 2.28，QEMU 原生编译）

关键点：**旧世界不能用官方 rustup**。官方 loongarch64 的 `std` 基线是 glibc 2.36，
装上去编出来的东西在麒麟 V10 上加载即失败。必须用龙芯自己的源 `rust-lang.loongnix.cn`，
它按旧世界 ABI 分发 `std`。

CI 里的 `build-linux-loong64-legacy` job 走「镜像决定世界」这条路：

| 项 | 取值 |
| --- | --- |
| 构建镜像 | `cr.loongnix.cn/library/debian:buster`（旧世界、glibc 2.28，公开可拉） |
| 有麒麟授权时 | `cr.kylinos.cn/kylin/kylin-server-micro:v10sp3-2403` |
| 执行方式 | `docker/setup-qemu-action` 注册 binfmt → `docker run --platform linux/loong64` |
| 工具链 | `https://rust-lang.loongnix.cn/rustup-init.sh`（**不是** `sh.rustup.rs`） |
| 触发 | tag / 手动必跑；普通 push 需设仓库变量 `RUSTPIN_BUILD_LOONGARCH_LEGACY=true` |

脚本是 `scripts/build-loong64-legacy.sh`（POSIX sh，容器内执行）。本机 loongarch64 机器上
也可以直接跑它，不需要容器。

三个已知风险（按概率排）：

1. **旧世界镜像的 apt 源可能已 EOL**，装不上 `gcc`。脚本只在 `cc` 缺失时才装，失败会明确报错；
   这时换 `kylin-server-minimal` 或挂内网源。
2. **麒麟 V10 自带 GCC 7.3 / binutils 2.31**，可能链不动旧世界 Rust 的目标文件
   （报 `R_LARCH_*` 重定位不支持）。脚本第一步会打印 `cc`/`ld` 版本，先看这个。
3. **QEMU 下编译很慢**（首次 30~60 分钟），`.ci` 目录（`CARGO_HOME` + `RUSTUP_HOME` + `target`）
   整体做了 `actions/cache`，第二次起会快得多。

### 自建 runner（备选，需要真机时）

```bash
mkdir actions-runner && cd actions-runner
curl -O -L https://github.com/actions/runner/releases/download/v2.339.1/actions-runner-linux-<arch>.tar.gz
tar xzf actions-runner-linux-<arch>.tar.gz
./config.sh --url https://github.com/xiaoxiaocoder/RustPin --token <RUNNER_TOKEN> \
  --labels linux,loongarch64      # mips64el 机器改成 linux,mips64el
./run.sh                          # 或注册成 systemd 服务
```

注册好后，`.github/workflows/node-addon-xinchuang.yml`（手动触发）里的
`runs-on: [self-hosted, linux, loongarch64]` 会自动匹配。

### mips64el 注意事项

- `mips64el-unknown-linux-gnuabi64` 是 Tier 3，官方不分发 `rust-std`，必须
  `rustup component add rust-src` + `-Z build-std=std,panic_abort`（zigbuild 交叉时也一样）。
- 机器上需要有 `mips64el-linux-gnuabi64-gcc` 作为链接器（`apt install gcc-mips64el-linux-gnuabi64`）。
- 也可以在 x86 上用 `qemu-mips64el` + 交叉工具链，但编译速度会慢一个数量级。

## 6. 本地模拟 CI

```bash
# 与 CI 相同的 Linux 构建（glibc 2.31）
docker run --rm -v "$PWD":/w -w /w rust:bullseye \
  bash -lc 'apt-get update && apt-get install -y git nodejs && \
            cargo build --profile node-release -p rustpin-napi --target x86_64-unknown-linux-gnu && \
            node scripts/package-native.mjs --target x86_64-unknown-linux-gnu --suffix linux-x64-gnu'

# Linux 冒烟（Xvfb）
npm --prefix examples/electron test
```

## 7. 产物命名约定

`rustpin.<platform>-<arch>-<abi>.node`，与 napi-rs 生态一致，便于将来接 `@napi-rs/cli` 或
按 `optionalDependencies` 分发子包：

```
rustpin.win32-x64-msvc.node   rustpin.win32-ia32-msvc.node
rustpin.darwin-x64.node       rustpin.darwin-arm64.node
rustpin.linux-x64-gnu.node    rustpin.linux-arm64-gnu.node
rustpin.linux-loong64-gnu.node rustpin.linux-mips64el-gnu.node
```
