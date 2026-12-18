# 自建 Runner 注册与接入手册

本手册用于把 macOS、信创（x64 / arm64 / loongarch64 / mips64el）机器接入本仓库的
Actions 流水线，产出对应的 `rustpin.*.node`。

> 结论先说：**注册 runner 是「在目标机器上装一个常驻服务」，不是网页操作。**
> 网页只用来取一次性注册 token 和开关仓库变量，其余都在机器上敲命令。

---

## 0. 先决定哪台机器跑什么

| 目标产物 | 需要的机器 | runner 标签 | 产物来源 |
| --- | --- | --- | --- |
| `darwin-arm64` | Apple Silicon Mac（macOS ≥ 12） | `self-hosted,macOS,ARM64` | 原生编译 |
| `darwin-x64` | 同一台 Apple Silicon Mac 即可 | `self-hosted,macOS,ARM64` | 交叉编译 |
| `linux-x64-gnu` | 任一 x86_64 Linux | `self-hosted,linux,x64` | 容器内编译 |
| `linux-arm64-gnu` | 鲲鹏 / 飞腾等 arm64 Linux | `self-hosted,linux,arm64` | 容器内编译 |
| `linux-loong64-gnu` | **x86_64 机器即可** | `self-hosted,linux,loongarch64` | 交叉编译 |
| `linux-mips64el-gnu` | **x86_64 机器即可** | `self-hosted,linux,mips64el` | 交叉编译（nightly） |

型号提醒：**Intel Mac 也能出 `darwin-arm64`**——Xcode 12.2 起 SDK 自带 arm64 slice，
`rustup target add aarch64-apple-darwin` 后即可交叉编译（只能编译、不能在本机运行）。
用 Intel Mac 当 runner 时，标签写 `self-hosted,macOS,X64`，两个 target 都跑得出来。

---

## 1. 取注册 token

### 方式 A：网页（推荐，最直观）

1. 打开 `https://github.com/xiaoxiaocoder/RustPin/settings/actions/runners`；
2. 点 **New self-hosted runner**，选目标系统 / 架构，页面会给出下载地址与 `./config.sh` 命令；
3. 命令里的 `--token XXXX` 就是注册 token，**有效期 1 小时**，期间可以给多台机器复用。

### 方式 B：API（脚本化时用）

需要 PAT 带 `Administration: Read and write`：

```bash
TOKEN=<你的 PAT>
curl -s -X POST \
  -H "Authorization: Bearer $TOKEN" \
  https://api.github.com/repos/xiaoxiaocoder/RustPin/actions/runners/registration-token
# → {"token":"AXXXX...","expires_at":"..."}
```

查看已注册的 runner：

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  https://api.github.com/repos/xiaoxiaocoder/RustPin/actions/runners
```

---

## 2. macOS（最低 macOS 12）

```bash
mkdir -p ~/actions-runner && cd ~/actions-runner
curl -O -L https://github.com/actions/runner/releases/download/v2.339.1/actions-runner-osx-arm64-2.339.1.tar.gz
tar xzf actions-runner-osx-arm64-2.339.1.tar.gz

# 链接 .dylib、otool 校验 minos 都依赖它
xcode-select --install

./config.sh \
  --url https://github.com/xiaoxiaocoder/RustPin \
  --token <REGISTRATION_TOKEN> \
  --name mac-arm64 \
  --labels self-hosted,macOS,ARM64 \
  --work _work

# 装成 launchd 服务（开机自启）
./svc.sh install && ./svc.sh start
```

验证：`./run.sh` 前台出现 `Listening for Jobs`；或 `./svc.sh status` 显示 started。

Intel Mac 用 `actions-runner-osx-x64-*.tar.gz`，标签改成 `self-hosted,macOS,X64`。

---

## 3. Linux x64 / arm64（含麒麟、统信）

```bash
mkdir -p ~/actions-runner && cd ~/actions-runner
curl -O -L https://github.com/actions/runner/releases/download/v2.339.1/actions-runner-linux-x64-2.339.1.tar.gz
# arm64 机器：actions-runner-linux-arm64-2.339.1.tar.gz
tar xzf actions-runner-linux-*.tar.gz

./config.sh \
  --url https://github.com/xiaoxiaocoder/RustPin \
  --token <REGISTRATION_TOKEN> \
  --name xinchuang-x64 \
  --labels self-hosted,linux,x64 \
  --work _work

sudo ./svc.sh install && sudo ./svc.sh start
```

**必须装 Docker**：`build-linux` 用 `container: rust:bullseye` 把 glibc 基线钉在老版本，
没有 Docker 这组 job 会直接失败。runner 用户要能免 sudo 使用 docker：

```bash
sudo usermod -aG docker $USER   # 重新登录生效
docker info                     # 不报权限错误即可
```

如果确实不能装 Docker，就把该 job 的 `container:` 去掉，改用
`dtolnay/rust-toolchain@stable` 直接装工具链（代价是 glibc 基线跟着宿主走）。

---

## 4. 龙芯 / 申威（loongarch64、mips64el）

这两条只是**交叉编译**，不需要对应架构的机器，也不需要 qemu（qemu 只在你要
「在 x64 上运行龙芯产物」时才需要）。

```bash
# 1) 在 x86_64 Linux 上装官方 linux-x64 runner，打目标架构标签
./config.sh --url https://github.com/xiaoxiaocoder/RustPin \
  --token <REGISTRATION_TOKEN> \
  --name build-loongarch64 --labels self-hosted,linux,loongarch64 --work _work

# 2) 交叉工具链
sudo apt install -y gcc-loongarch64-linux-gnu gcc-mips64el-linux-gnuabi64
rustup target add loongarch64-unknown-linux-gnu
rustup toolchain install nightly && rustup +nightly component add rust-src
```

`mips64el` 在 CI 里走 nightly + `-Z build-std=std,panic_abort`（Tier 3 没有预编译 std）。

---

## 5. 标签与 workflow 的对应关系

runner 上 `--labels` 填的标签必须**完整覆盖** workflow 的 `runs-on`：

| workflow 里的写法 | runner 上必须有的标签 |
| --- | --- |
| `runs-on: [self-hosted, linux, loongarch64]` | `self-hosted` `linux` `loongarch64` |
| `runs-on: [self-hosted, linux, mips64el]` | `self-hosted` `linux` `mips64el` |
| `runs-on: [self-hosted, macOS, ARM64]` | `self-hosted` `macOS` `ARM64` |

`self-hosted`、系统名、架构名是 runner 自带的默认标签；自定义标签（如 `loongarch64`）
必须显式写进 `--labels`。改了标签不用重装，`./config.sh remove` 后重新 `config.sh` 即可。

---

## 6. 切到自建 Mac runner 要改的两处

### 6.1 `build-macos` 的 matrix

`.github/workflows/node-addon.yml`：

```yaml
    strategy:
      fail-fast: false
      matrix:
        include:
          - artifact: darwin-arm64
            os: [self-hosted, macOS, ARM64]
            target: aarch64-apple-darwin
          - artifact: darwin-x64
            os: [self-hosted, macOS, ARM64]   # arm64 机器交叉编译 x86_64
            target: x86_64-apple-darwin
```

`env.MACOSX_DEPLOYMENT_TARGET: '12.0'` 与 `Verify deployment target` 步骤保持不变——
这是「最低 macOS 12」的保证，改 runner 不影响。

### 6.2 打开开关

仓库 **Settings → Secrets and variables → Actions → Variables → New repository variable**：

- Name：`RUSTPIN_BUILD_MACOS`
- Value：`true`

默认不设这个变量时 darwin job 会被 `if:` 跳过（GitHub 托管 macOS runner 在这个账号下
拿不到，会 0 步 cancelled 或长期 queued，把整条流水线卡死）。

**顺序很重要**：先让 runner 变绿 Idle，再设变量；否则 job 会一直排队。

---

## 7. 验收清单

```bash
# 1) runner 在线
./run.sh          # 看到 "Listening for Jobs"

# 2) 触发一次构建（推到 feat 分支或手动 dispatch）

# 3) 本地校验产物
otool -l rustpin.darwin-arm64.node | grep -A4 LC_BUILD_VERSION
#    → minos 12.0

objdump -p rustpin.win32-x64-msvc.node | grep -i SubsystemVersion
#    → 6.0（Win7 可用）

objdump -T rustpin.linux-x64-gnu.node | grep -E 'GLIBC_2\.(1[7-9]|2[0-9])'
#    → 除 clock_gettime 是强符号(DF)外，其余都是弱符号(w)，硬性要求仅 2.17
```

产物命名：`rustpin.<platform>-<arch>[-abi].node`，同时生成同名 `.sha256`。

---

## 8. 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| job 一直 `queued`，没有 runner 接管 | 标签不匹配，或 runner 离线 | Settings → Runners 看是否 Idle；核对 `runs-on` 与 `--labels` |
| `config.sh` 报 token 无效 | token 超过 1 小时 | 重新取一次 |
| runner `Offline` | 服务没起来 / 机器重启 | `sudo ./svc.sh status`、`sudo ./svc.sh start` |
| Linux job 报 `docker: not found` | 没装 Docker 或没在 docker 组 | 见第 3 节 |
| 构建到一半磁盘满 | `_work` 里堆了 target | 定期 `rm -rf _work/RustPin/RustPin/target`，或加 `cargo clean` 定时任务 |
| `GLIBC_2.xx not found` | 产物不是 bullseye 容器出的 | 恢复 `container: rust:bullseye` 重新构建 |
| macOS 产物加载即崩 | 系统 < 12，或 `minos` 不是 12.0 | `otool -l` 核对，重新构建时确认环境变量 |
| 想换 runner 名字/标签 | 标签在注册时写死 | `./config.sh remove` 后重新 `config.sh` |

---

## 9. 安全提醒

- runner 是**能执行仓库代码的机器**，只给可信仓库用；公共仓库不要挂自建 runner
  （任何人提 PR 都能在你的机器上跑代码）。本仓库为 public，因此建议：
  - 只在 `push` / `workflow_dispatch` 上跑自建 runner，**不要**在 `pull_request` 上跑；
  - 或把仓库转 private 后再用自建 runner 跑 PR。
- 注册 token 等同临时凭证，别提交进仓库、别贴进群聊。
- `_work` 目录会缓存代码与产物，多仓库共用一台 runner 时用 `--work` 分目录。
