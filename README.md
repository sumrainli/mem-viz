# MemViz · 多语言运行时内存可视化

MemViz 面向编程初学者和计算机系统课程。各语言 adapter 记录真实执行时的源码行、栈帧、变量、对象和事件。浏览器根据记录模拟分配、释放和地址复用，支持逐步检查变量和字节。

- **开始使用**　运行 `node server/server.mjs` 后打开 [在线编程](http://127.0.0.1:8787/ide.html)。默认使用 Docker，镜像与本机调试方式见[运行环境](#web-在线编程环境)。也可以直接打开 `web/index.html` 或 `out/preview.html` 浏览已录制的示例。
- **两种主题**　首页、编辑器和分享回放页右上角可切换「实验室」和「硬件」。同源页面保存偏好，切换不影响播放步骤、速度和选区。
- **内存画布**　每格 1 B，桌面每行 16 B，窄屏每行 8 B。可切换变量、地址和字节三种视图。分配地址与字节编码为教学模拟，不能用来测量进程的真实内存占用。
- **已接入 adapter（15 份示例）**：
  - **Java**（`adapters/java`，JDK JDI 真实执行追踪）——6 份示例；
  - **Python（基础版）**（`adapters/python`，`sys.settrace` 行级追踪 + 可达性 BFS）——5 份示例（遍历、递归、引用与对象、闭包 cell、类属性 / `__slots__` / dict / set）；
  - **C（基础版）**（`adapters/c`，LLDB 行断点 + `malloc` 断点）——2 份示例（`malloc` 数组遍历 / 结构体指针、别名、字符串、全局变量）；
  - **JavaScript（基础版）**（`adapters/js`，Node.js Inspector 子进程单步）——2 份示例（数组遍历与游标 / 对象、Set、模块全局环境）。
- **在线运行**　Python 和 Java 支持编辑并重新运行。C 和 JavaScript 使用现有追踪文件回放。

![实验室主题下的 Java 内存回放，三条同色箭头从 user、alias 和 u 指向同一个 User 对象](docs/preview.svg)

在 [ReferenceDemo 第 12 步](out/preview.html#step=11) 打开「引用连线」，可以看到 `user`、`alias` 和 `u` 指向同一个对象。通过 `u` 把 `age` 从 20 改成 21 后，另外两个引用也能读到新值。

<details>
<summary>查看首页和示例库</summary>

![MemViz 首页展示列表遍历、语言筛选器和示例库](docs/home.png)

</details>

**在线示例**（GitHub Pages）：
Java：[数组遍历](https://memviz.movtrue.com/preview-traverse.html) · [递归压栈/弹栈](https://memviz.movtrue.com/preview-recursion.html) · [指针压缩开](https://memviz.movtrue.com/preview-size.html) · [指针压缩关](https://memviz.movtrue.com/preview-size-nooops.html)
Python：[遍历（游标 i）](https://memviz.movtrue.com/preview-py-traverse.html) · [递归 fact(4)](https://memviz.movtrue.com/preview-py-recursion.html) · [引用与对象](https://memviz.movtrue.com/preview-py-reference.html) · [闭包 cell](https://memviz.movtrue.com/preview-py-closure.html) · [类属性 / dict / set](https://memviz.movtrue.com/preview-py-class.html)
C：[malloc 数组遍历](https://memviz.movtrue.com/preview-c-traverse.html) · [结构体指针与全局区](https://memviz.movtrue.com/preview-c-reference.html)
JS：[数组遍历与游标](https://memviz.movtrue.com/preview-js-traverse.html) · [对象 / Set / 全局环境](https://memviz.movtrue.com/preview-js-reference.html)
· [项目主页](https://memviz.movtrue.com/)

## 状态与路线

- **已完成**：Java adapter（JDI 真实执行追踪、可达堆图、事件 diff、操作数栈桥接）；Python adapter 基础版（`sys.settrace`、dict/set/闭包 cell/类属性/`__slots__`、返回逐帧弹栈）；C adapter 基础版（LLDB 行断点 + malloc 断点、栈帧/局部/全局、malloc 堆块、结构体/数组/字符串）；JavaScript adapter 基础版（Node Inspector 行级单步、对象/数组/Set/Map/函数、模块全局环境）。  
  查看器提供两种主题、线性字节模拟和 15 个示例。CI 会重新采集示例并验证追踪和预览。
- **已完成（基础版）**：Web 在线编程环境——`web/ide.html` 编辑器 + `server/server.mjs` 运行服务、Docker 沙箱（无网络 / 只读根 / 非 root / 资源与超时限制）、python + java 在线运行、编译/语法错误回显、运行结果内嵌查看器、`/s/<id>` 分享链接。
- **下一步**：完善在线部署和配额，接入 C 与 JavaScript 在线运行，继续改进生成器、异常栈、闭包和内存分配追踪。
- **之后**：更多语言（C++ / Go / Rust 等）、更多教学主题（值传递 vs 引用传递、GC 可达性、常量池、集合内部结构）；VS Code 扩展薄壳、多文件源码与返回值展示。

## 目录

```
mem-viz/
├── adapters/
│   ├── README.md             # adapter 契约：trace JSON、meta.regions、如何接入新语言
│   ├── java/src/memviz/      # Java adapter（纯 JDK，无第三方依赖）
│   │   ├── Tracer.java       # CLI：编译 → JDWP 启动 → JDI 单步 → 输出 trace
│   │   ├── Snapshotter.java  # 单步快照：栈帧 locals/this、可达堆图、静态字段
│   │   ├── Val / FrameInfo / HeapObj / LocalVar / Snapshot
│   │   └── Json.java         # 极简 JSON 序列化
│   ├── python/memviz_py_adapter.py  # Python adapter（基础版）：sys.settrace 行级追踪
│   ├── c/memviz_c_adapter.py        # C adapter 包装器：cc 编译 + 调用 LLDB
│   ├── c/trace_lldb.py              # LLDB 驱动：行断点 / malloc 断点 / 帧与全局变量编码
│   └── js/memviz_js_adapter.mjs     # JS adapter：Node --inspect-brk 子进程 + CDP 单步
├── samples/                  # Java adapter 示例
│   ├── ReferenceDemo.java    # 构造器、别名引用、字段修改、静态字段、置 null
│   ├── ArrayDemo.java        # 数组创建、逐格写入、for 遍历（索引游标移动）
│   ├── SizeDemo.java         # int/long/double/boolean 变量与对象、静态 long（块跨度差异）
│   ├── RecursionDemo.java    # fact(4) 递归——5 帧逐层压栈、逐层弹栈
│   └── TraverseDemo.java     # 求最大值与和的 for 遍历——游标 i 1→3、max/sum 变化
├── samples/python/           # Python adapter 示例
│   ├── traverse_demo.py      # list 创建 + for 遍历（游标 i 1→3）
│   ├── recursion_demo.py     # fact(4) 递归——6 帧逐层压栈、逐帧弹栈
│   ├── reference_demo.py     # 对象(User)、别名引用、字段修改、置 None
│   ├── closure_demo.py       # 闭包：两个独立 function/cell 对象、nonlocal 修改共享 cell
│   └── class_demo.py         # 类属性 Counter.total、__slots__ 实例、dict 字段更新、set 增元素
├── samples/c/                # C adapter 示例
│   ├── traverse_demo.c       # malloc int[4] + for 遍历（游标 i）
│   └── reference_demo.c      # 结构体指针、别名、字符串指针、全局 counter
├── samples/js/               # JS adapter 示例
│   ├── traverse_demo.js      # 数组遍历与游标 i，模块全局 lastSum
│   └── reference_demo.js     # 对象别名/字段修改、Set、模块全局 totalBirthdays
├── viewer/
│   ├── index.html            # 只读回放入口
│   ├── pages.html            # 页级模拟器
│   ├── template.mjs          # 分享与离线回放共用的打包逻辑
│   └── build-preview.mjs     # 把任意 trace.json 内嵌成自包含的 preview.html
├── server/
│   ├── server.mjs            # 零依赖 Node HTTP 服务：静态页 / API / 分享页
│   ├── sandbox.mjs           # Docker 沙箱执行（python / java adapter），支持本地调试回退
│   └── test.mjs              # 在线环境集成测试（运行、分享、错误、限额）
├── web/
│   ├── index.html            # 演示站首页
│   ├── app.css / ui.js       # 双主题与共用控件
│   ├── home.js / hero.js     # 示例筛选和首页演示图
│   ├── memory.js             # 从执行快照生成模拟字节布局
│   ├── replay.js             # 编辑器、运行和回放控制
│   └── ide.html              # 在线编程页（编辑器 + 运行 + 内嵌内存板 + 分享）
├── scripts/run.sh            # Java adapter：编译 → 追踪示例 → 生成 preview
├── scripts/run-python.sh     # Python adapter（traverse/recursion/reference/closure/class）
├── scripts/run-c.sh          # C adapter（traverse/reference）
├── scripts/run-js.sh         # JS adapter（traverse/reference）
├── scripts/verify.mjs        # 校验全部 15 份 trace 步数、config、regions 与内嵌预览
├── web/index.html            # 演示站首页（GitHub Pages）
├── docs/preview.svg          # Java 对象引用回放，同时用于网站的 screenshot.svg
├── docs/home.png             # 首页和示例库
├── docs/ide.png              # 在线编程与字节视图
├── .github/workflows/        # CI（追踪 + 校验）与 Pages 部署
├── out/                      # 提交的演示产物：trace*.json、preview*.html
├── LICENSE                   # MIT
└── README.md
```

## 快速开始

依赖：JDK 17+（Java adapter；开发环境 25，CI 用 21）、Python 3.10+（Python adapter；CI 用 3.13）、C 编译器 + LLDB（C adapter；macOS Xcode CLT，Linux 安装 `clang`/`lldb`）、Node 22+（JS adapter 使用内置 WebSocket，CI 用 22）。查看器本身无依赖，可播放任意 adapter 产出的 trace JSON。

```bash
git clone https://github.com/sumrainli/mem-viz.git
cd mem-viz
./scripts/run.sh                       # ReferenceDemo → out/trace.json + out/preview.html
./scripts/run.sh ArrayDemo             # → out/trace-ArrayDemo.json + out/preview-array.html
./scripts/run.sh SizeDemo              # → out/trace-SizeDemo.json + out/preview-size.html
./scripts/run.sh RecursionDemo         # → out/trace-RecursionDemo.json + out/preview-recursion.html
./scripts/run.sh TraverseDemo          # → out/trace-TraverseDemo.json + out/preview-traverse.html
JVM_ARGS="-XX:-UseCompressedOops" ./scripts/run.sh SizeDemo nooops
                                       # → out/trace-SizeDemo-nooops.json + out/preview-size-nooops.html

./scripts/run-python.sh class          # Python → out/preview-py-class.html
./scripts/run-c.sh traverse            # C → out/trace-c-traverse.json + out/preview-c-traverse.html
./scripts/run-js.sh reference          # JS → out/trace-js-reference.json + out/preview-js-reference.html
node scripts/verify.mjs                # 校验全部 15 份 trace / 预览（6 Java + 5 Python + 2 C + 2 JS）
```

### 区域模型

适配器通过 `meta.regions` 描述区域。查看器优先使用 `step.regions[slot]`，也接受原有的 `frames`、`heap` 和 `statics`。字节视图按 `frames`、`objects`、`bindings` 三类汇总到栈、堆和全局区。完整格式见 [adapter 契约](adapters/README.md)。

### 独立的页级模拟器

旧版页级模拟器单独保留在 `viewer/pages.html`，不随字节回放页面打包。

默认画布每格表示 1 B。以 Java 的 100 个 int 元素为例，元素数据共 400 B，数组头和对齐另计。更换系统页大小不会改变这 400 B。
分页视图另外模拟代码、数据、堆和栈。每个小变量、元素或头部独占一个示意格，实际系统中的多个值可以共享一页。缺页、换出和回收计数只描述这次模拟。
交互：**拖拽平移**、滚轮 / 双指缩放、双击适应；工具栏 `适应` 聚焦低地址工作集，`全部` 显示整条地址空间。

- 栈从高地址向下增长。对象从快照消失后，模型释放对应的堆空间，并优先复用空洞。
- 首次访问触发模拟缺页，连续 5 步未触及的页会被标记为换出。

- 分页模型使用适配器记录的页大小。
  - Java 用 `getconf PAGESIZE`，Python / C 用 `os.sysconf("SC_PAGE_SIZE")`，Node 用 `getconf PAGESIZE` 探测页大小（Linux 常见 4096 B，macOS arm64 16384 B，Windows 回退 4096 B），写入 `meta.config.cellBytes` / `pageBytes` 并标注 `cellUnit: "页"`。
  - 对象头、引用、帧头及类型的字节宽度来自适配器配置。分页模拟将这些尺寸换算为示意格。
  - 点击某个格子可查看模拟地址、内容、内存段和状态。

- 产物：`out/trace-*.json` 是追踪结果（含 `meta.config` 实际 JVM 布局参数）；`out/preview-*.html` 是内嵌数据的自包含页面，直接双击打开。
- `JVM_ARGS` 会同时传给被追踪 JVM 和配置探测（`-XX:+PrintFlagsFinal -version`），所以尺寸随真实开关变化。
- 点击 `MemViz` 返回首页。本地直接打开预览时，首页路径为 `../web/index.html`。
- 在页面里用 `⏮` / `◀` / `▶`、滑动条、`播放` 或键盘 `←` `→` 切换步骤；`⏮`（或键盘 `Home`）可一键回到第 1 步，`End` 跳到末尾；URL 加 `#step=9` 可直达某一步。
- 也可以走服务器方式看原始页面：`python3 -m http.server 8000`，打开
  `http://localhost:8000/viewer/index.html`（该页面会 `fetch('../out/trace.json')`）。

单独调用追踪器：

```bash
java --add-modules jdk.jdi -cp out/adapter-classes memviz.Tracer \
  --source samples/SizeDemo.java --out out/trace.json \
  [--class Main] [--max-steps 400] [--verbose] [--jvm-args "-XX:-UseCompressedOops"]
```

## Web 在线编程环境

![硬件主题下的 Python 编辑器，左侧显示列表遍历源码和控制台输出，右侧显示 max_v 的字节变化](docs/ide.png)

图中程序遍历列表 `[12, 7, 30, 18]`。当 `max_v` 从 12 更新为 30 时，橙框标出整个 8 字节模拟变量槽，实心橙色标出发生变化的低位字节 `1E`。

```bash
# 1) 准备沙箱镜像（默认镜像；也可用 MEMVIZ_PY_IMAGE / MEMVIZ_JAVA_IMAGE 指定已有镜像）
docker pull python:3.13-slim
docker pull eclipse-temurin:21-jdk-alpine   # 需要在线运行 Java 时

# 2) 启动服务（默认 http://127.0.0.1:8787）
node server/server.mjs
# 打开 http://127.0.0.1:8787/ide.html
```

- 编辑器支持示例切换、缩进、语法高亮、控制台和编译错误定位。选择示例时，若本地已有源码一致的追踪记录，会标明“示例回放”。点击运行或按 Ctrl / ⌘ + Enter 才会提交到服务器。编辑后清除旧结果。
- Windows 本地调试可运行 `./scripts/local.ps1`。脚本优先使用已配置的 `JAVA_HOME`、`MEMVIZ_PYTHON` 和 PATH，也会查找本机开发缓存。只监听 127.0.0.1，直接在本机执行代码，仅用于可信输入。
- 接口可通过 `POST /api/run` 提交源码。成功时返回 `id`、`shareUrl`、`expiresAt`、步数及输出。Java 目标非零退出或 Python 显式失败退出时，接口返回 HTTP 422，保留标准输出、错误和目标退出码，不生成分享链接。通过 `GET /api/traces/:id` 读取轨迹，`GET /s/:id` 打开回放。
- 打开追踪文件时，编辑器先验证轨迹。覆盖尚未保存的代码前会询问，取消或验证失败时保留当前源码、语言、步骤和分享链接。
- 每步默认最多展开 200 个不同的堆对象。对象超限时程序继续执行，回放提示“部分对象已省略”。只有实际省略对象的步骤带有 `objectsOmitted` 标记。
- 运行沙箱（`MEMVIZ_SANDBOX=docker`，默认）：
  - 每次运行一个 `docker run --rm --network=none --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534` 容器，加 `--pids-limit 64`、`--memory 256m`、`--cpus 0.5`（Java 为 `128 / 512m / 1`）、`--tmpfs /tmp`，只挂载本次临时工作目录与只读 adapter 文件。
  - 请求体上限 160 KiB，UTF-8 源码上限 80 KiB，超限返回 HTTP 413。并发默认 2。Docker 模式下 Python 外层超时 14 秒，Java 编译和运行合计默认 22 秒。使用纯软件模拟 CPU 时，服务启动前可设置 `MEMVIZ_DOCKER_JAVA_TIMEOUT_MS`，单位为毫秒，范围为 1000 到 300000。更长的时限会让慢任务占用并发名额更久。
  - Python：`python:3.13-slim` 中 `python3 -I /adapter/adapter.py --source /work/main.py --out /work/trace.json`；Java：`eclipse-temurin:21-jdk-alpine` 中编译 `adapters/java/src` 后调用 `memviz.Tracer`（单文件，自动识别 `public class X` 作为文件名）。
  - 分享文件保存在 `server/data/traces/`，与运行临时目录 `server/data/work/` 分开。新链接默认有效 30 天。`MEMVIZ_SHARE_TTL_DAYS` 接受 0 到 36500 的天数，0 表示永久保留。调整配置只影响新链接。过期后两个读取接口立即返回 404，服务在启动及每小时清理到期文件。未写入有效期的历史记录会保留。
- 默认运行 `node server/test.mjs` 即可测试本地模式，无需 Docker。测试用 `MEMVIZ_DATA_DIR` 指定独立的临时目录，验证运行、分享、超时和清理。已有镜像时可另外运行 `MEMVIZ_SANDBOX=docker node server/test.mjs`。CI 在 Linux 上分别运行这两组测试，容器使用默认时限。
- 本地 Java 适配器编译限时 12 秒，追踪限时 20 秒。超时后 Windows 用 `taskkill /T` 按本次进程编号终止进程树，POSIX 系统终止本次运行的独立进程组。若无法确认终止，接口会提示检查运行环境。
- 本地调试回退：`MEMVIZ_SANDBOX=local node server/server.mjs` 在宿主机直接跑 adapter（**无容器隔离，只用于本机调试，切勿用于公网不可信代码**）。
- 公网部署提醒：放在 HTTPS 反向代理后，限制请求体/频率，持久化 `server/data/traces` 并定期清理，按需加账号/配额；GitHub Pages 是静态托管，`ide.html` 在 Pages 上只显示界面并提示需另行部署 `server/server.mjs`。服务端默认监听 `127.0.0.1`，用 `HOST`/`PORT` 调整。

## 查看器交互

- “引用连线”默认关闭。悬停引用时只显示它指向堆对象的箭头，悬停对象头时显示所有指向该对象的箭头。打开开关后，画布内的连线全部可见。颜色按目标对象编号分配，指向同一对象的连线同色，前后跳转时保持稳定。点击可固定选区和详情。当前步申请的字节都在画布上，引用两端总是同时可见。
- 连线从小圆点出发，圆点在存放引用的变量格子边上；箭头整个落在它指向的对象头内部，而不只是停在边缘，进入方向垂直于对象的边。箭头优先落在对象头上没有文字的位置；四周都被文字挡住时只浅浅进入，避免盖住文字。连线绘制在格子标注文字之上。

- 代码栏蓝色表示当前停靠行，橙色表示上一步停靠行。行级追踪可能在同一行多次停靠。下方事件来自相邻快照的差异，无法观察两次停靠之间的全部写入。
- 栈从高地址向低地址扩展，蓝色表示栈帧和变量。堆对象以青绿色显示，按对象编号保持身份，优先使用放得下的低地址空洞。紫色表示静态或全局绑定。灰色格子是未映射的地址。对象从快照消失时，字节模型释放其空间，这不代表运行时已经完成垃圾回收。
- 画布是程序的模拟地址空间，每格 1 B，地址是相对偏移。静态数据在最低处，堆在它之上向上增长，栈固定在最高处向下增长，堆和栈之间始终留着未映射的空闲地址，不会挨在一起。
- 堆对象没有自己的名字，变量名属于栈上的变量，同一个对象可以被多个变量引用，也可以暂时没有变量引用它。堆上的对象头始终显示类型和编号，例如 `User #55`，编号在整段程序里保持不变；字符串对象同样带类型和编号，再跟上内容，例如 `String #54 "Tom"`。有变量指向它时在后面标出来，例如 `User #55 ← user, alias`。栈上引用它的变量写成 `this → User #55`；指向字符串时写成 `name → "Tom"`，悬停可看到完整内容。被别的对象的字段引用时写成 `User.name`。
- 一行代码里的多个变化记录在同一个快照里。前进到下一步时，这些变化按内存中必然的先后顺序依次出现：先是新分配的堆对象，再是压入的栈帧，最后高亮写入的值。拖动进度条、后退或系统开启“减少动态效果”时不播放动画。
- 每块区域还会预留自己尚未写入的空间，用该区域的浅色表示：堆按整行扩展，顶部始终多留一行备用；栈在当前最深的帧下面多映射一行。右下角显示当前已写入和已预留的字节数。地址空间大小按整份追踪的峰值预留，最小 192 B。
- 画布背景是一片无限延伸的灰色空闲内存格。每个已写入的字节是一格独立的小方块，格子之间保留缝隙；同一段分配内部的格子也不合并。拖拽平移；滚轮平移，Ctrl/⌘ + 滚轮或右下角按钮缩放；双击空白处或点“居中”复位。画布默认适应可视区宽度。点击变量或对象查看连续区间、引用来源和字段占用。
- 字节模式根据 `meta.config` 的字节序、引用宽度、类型宽度、头部长度和对齐参数编码。默认小端。引用按模拟基址 `0x1000` 加偏移编码，空引用为零。字符串采用展示文本的 UTF-8 近似。Python 标量使用简化的值槽。对象头等无法从快照还原的字节显示为 `··`。橙框表示新建或变化的区间，实心橙色表示有可比较旧值且内容发生变化的字节。
- 分享链接带有当前步骤，访问者需要能连接到运行服务。本机调试时可从源码栏右上角菜单下载独立 HTML 回放文件或 JSON 追踪文件。它们包含源码和运行数据，请确认内容适合分享。

## 多语言架构

- **统一 trace JSON 是唯一接口**：adapter 负责采集某门语言的执行快照并输出 `meta + steps`（格式见下节）；查看器不包含任何 Java 特化逻辑，只按 `meta.config` 与 trace 内容渲染。
- **每门语言放一个目录**：`adapters/java`（已实现）、后续 `adapters/python`、`adapters/c`、`adapters/js` 等；各 adapter 可以有独立的采集机制（调试器 / 运行时钩子 / 字节码或 IR 插桩），但输出同一份 trace。
- **语言差异进 `meta.config` 与字段**：引用宽度、对齐、对象头布局、是否压缩指针等都放在 `meta.config`，由 adapter 按目标运行时实测后写入；查看器只按这些数字换算“占几格”。
- **新增语言步骤**：① 按 [adapters/README.md](adapters/README.md) 实现一个 CLI / 库产出 `trace-*.json`；② 用 `node viewer/build-preview.mjs <trace.json> <out.html>` 生成预览；③ 在 `scripts/verify.mjs` 和 CI 中加入该 adapter 的示例校验；④ 在演示站与 README 增加示例卡片。查看器代码无需改动。
- **世界观差异要显式建模**：Java 的 `#id` 是 `uniqueID`（引用不是地址）；C / C++ 等可暴露真实指针地址与字节偏移，在 adapter 输出中标明 `addressable / pointerWidth / endianness` 等字段，查看器再决定显示 `#id` 还是地址。

### 当前 Java adapter 的采集链路（已实现）

- `adapters/java` 用 `Tracer.java` 编译目标源码、通过 JDWP + JDI 单步采集并输出 `out/trace.json`；`scripts/run.sh` 封装“采集 + 生成预览”。
- `viewer/` 是通用查看器；`samples/` 下全部为 Java 示例，用于验证当前 adapter 与查看器。

## 工作流程（Java adapter）

1. **编译**：`ToolProvider` 调 `javac -g`，把源码编译到临时目录（单文件，public 类名即主类）。
2. **启动目标 VM**：`java -agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:<port> -cp <classes> <Main>`。
3. **附着**：JDI `SocketAttach` 连接；`MethodEntryRequest` 过滤主类，进入 `main` 后创建
   `StepRequest(STEP_LINE, STEP_INTO)`，并排除 `java.* / javax.* / jdk.* / sun.* / com.sun.*`。
4. **每步快照**：`Snapshotter` 读当前线程所有栈帧的 locals / `this`；从栈帧与静态字段出发 BFS 可达堆图
   （`ObjectReference.uniqueID()` 作稳定 ID，读实例字段、数组元素，String 作为叶子）；读用户类静态字段。
5. **事件 diff**：比较相邻快照，产出 `call / return / local / field / static / new / gc` 事件。
6. **操作数栈桥接**：`bridgeOperandStack` 后处理——JDI 看不到操作数栈，构造器/方法返回时新对象可能"消失"一步再出现，这里把它补回来。
7. **输出**：写 `out/trace.json`；`viewer/build-preview.mjs` 内嵌生成 `out/preview.html`。

### trace.json 结构

```
meta  { mainClass, stepCount, truncated, source, generatedAt,
        config { arch, compressedOops, compressedClassPointers, objectAlignment,
                 referenceBytes, klassBytes, markWordBytes, objectHeaderBytes, arrayHeaderBytes,
                 typeBytes? { "<type>": <bytes> } } }   // typeBytes 为多语言通用扩展（见 adapters/README.md）
steps [] {
  index, line, cls, method,
  frames [ { class, method, line, locals [ { name, value } ] } ],   // frames[0] 为当前帧
  heap   [ { id, type, kind: "object"|"string"|"array", fields?, elements?, length?, display? } ],
  statics { "ReferenceDemo.created": value },
  events [ { type, text, ... } ]
}
value = { kind:"primitive", type, value } | { kind:"ref", type, id, display? } | { kind:"null" }
```

`frames` 按 JDI 顺序（栈顶在前）；查看器渲染时把 `main` 放最上、当前帧高亮。
事件类型：`start / call / return / local / field / static / new / gc / step`。
完整的跨语言字段约定、不变量与新 adapter 接入步骤见 [adapters/README.md](adapters/README.md)。

### Python adapter（基础版）

```bash
./scripts/run-python.sh traverse      # → out/trace-py-traverse.json + out/preview-py-traverse.html
./scripts/run-python.sh recursion     # → out/trace-py-recursion.json + out/preview-py-recursion.html
./scripts/run-python.sh reference     # → out/trace-py-reference.json + out/preview-py-reference.html
./scripts/run-python.sh closure       # → out/trace-py-closure.json + out/preview-py-closure.html
./scripts/run-python.sh class         # → out/trace-py-class.json + out/preview-py-class.html
node scripts/verify.mjs               # 校验全部 15 份 trace / 预览（6 Java + 5 Python + 2 C + 2 JS）
```

- 采集：`sys.settrace` 行级事件（`line` / `return`），包含模块帧和函数帧（类体帧跳过）；局部变量取 `f_locals`（Python 3.13 的 `f_locals` 含闭包自由变量），模块全局变量进静态区；从栈帧 locals 与全局变量递归收集可达对象，支持 `str`、`list`、`tuple`、`dict`（键作字段）、`set` / `frozenset`（`kind: "set"`，按稳定顺序排成元素格）、带 `__dict__` 或 `__slots__` 的实例、闭包函数（`function <name>` 对象，字段 `cell <freevar>` 对应共享 cell）；循环引用安全。
- 类属性：源码中定义的类的数据属性（跳过方法 / 描述符 / dunder）写入静态区，键为 `Class.attr`（例如 `Counter.total`），修改时产生 `static` 事件。
- 字节模型将 int、float、bool 和引用近似为 8 B。返回事件先记录末行变化，再捕获弹栈。字典键保留类型区别，集合排序避免调用自定义 repr。
- 追踪器对可弱引用的实例使用弱引用。列表和字典仅在相邻已保存快照之间按身份匹配，若对象在两次采样间被销毁且地址立即复用，仍可能误判。当前主要支持单文件、主线程和普通函数。默认最多 400 步、每步 200 个对象。

### C adapter（基础版，LLDB）

```bash
./scripts/run-c.sh traverse      # → out/trace-c-traverse.json + out/preview-c-traverse.html
./scripts/run-c.sh reference     # → out/trace-c-reference.json + out/preview-c-reference.html
```

- 采集：`cc -g -O0` 编译后由 LLDB 批处理驱动（`adapters/c/trace_lldb.py`）在源码每一行设断点；在 `malloc` 处设断点记录 `(size)`，`StepOut` 取返回值地址，从而把指针变量映射为“malloc 块”；每个源码行暂停时读取栈帧（参数 + 已声明局部变量）、全局/静态变量（stack/static 区域）、指向 malloc 块/字符串的指针，按 `line / call / return` 做事件 diff。
- 字节模型按 C 类型估算宽度，指针按 8 B。达到 `--max-objects` 后，新增对象用省略标记代替，记录 `truncationReason: "max-objects"`，已有引用保持有效。
- 区域：`栈`、`堆`、`静态区`（.data/.bss 全局与静态变量），表头只写这三个专业名称。
- 已知限制：单文件 C、x86-64 / arm64（仅这两种 ABI 的寄存器）；只跟踪 `malloc`（不跟踪 `calloc/realloc`）；同一行上的声明在该行执行后下一步才显示；局部/全局聚合变量（结构体、数组）会展开为 `name.field` / `name[i]` 槽位；字符串字面量显示为 `char[]` 字符串堆块；需本机安装可用 LLDB。

### JavaScript adapter（基础版，Node Inspector）

```bash
./scripts/run-js.sh traverse      # → out/trace-js-traverse.json + out/preview-js-traverse.html
./scripts/run-js.sh reference     # → out/trace-js-reference.json + out/preview-js-reference.html
```

- 采集：子进程 `node --inspect-brk` 运行源码，adapter 通过 CDP WebSocket 附着并逐行 `Debugger.stepInto`（跳过 Node 内部帧），每个暂停点读取 callFrames 的 local/block 作用域变量；注入页面内的编码器用 `WeakMap` 给对象稳定逻辑 ID，递归编码对象/数组/Set/Map/函数/字符串；CommonJS 模块作用域的顶层数据绑定进入 `GLOBAL` 区域（函数声明跳过）。
- 字节模型按 8 B 表示引用和 Number。数组以描述符读取自有元素，访问器和空位分别标记为 `<accessor>` 和 `<empty>`。
- 区域：`调用栈`、`堆`、`全局环境`。
- 当前支持单文件 CommonJS 主线程，只跟踪源码文件内的调用栈。标准 Inspector 不暴露闭包环境，函数只显示为堆对象。普通对象跳过 getter，数组访问器使用占位。Map 对象键通过稳定编号区分，Set 按插入顺序显示。运行需要 Node 22+。

## 当前 Java adapter：语义与已知限制（教学近似模型）

- **每步显示的是"即将执行第 `line` 行之前"的状态**（上一条语句已经生效）。
- `id` 是 JVM 的 `uniqueID`，**不是真实内存地址**——Java 引用本就不是裸指针，不要把 `#41` 讲成地址。
- Java 对象布局根据目标 JVM 配置估算。`UseCompressedOops` 决定普通引用槽宽，`UseCompressedClassPointers` 单独决定对象头中的类指针宽度。数组只读取前 100 个元素，保留原始长度。画布只统计记录到的内容。使用 `--verbose` 可查看跳过字段的步骤、字段名和错误原因。
- **数组游标是启发式**：只识别命名为 `i / j / k / idx / index / p / pos` 的 int 局部变量，且数组要被同一帧的局部变量直接引用；2D 数组、对象字段里的数组、非典型索引命名不会出现游标。
- **操作数栈不可见**：已用前后两步桥接处理对象闪现；更彻底的说法需要 JVMTI 或字节码视角。
- `gc` 事件是**可达性推断**（上一步可达、本步不可达），不是真实 GC 发生的时刻。
- 只对触发事件的主线程做单步；只支持**单文件源码**（public 类名 = 主类名）；使用本机临时目录编译运行，**没有沙箱**，仅用于技术验证（对外服务前必须加容器隔离）。
- 上限：默认 400 步（超出标记 `truncated`）、单步最多 200 个堆对象、数组前 100 个元素、对象最多 40 个字段。

## 路线 / 待办

- 在线环境后续工作包括账户配额、运行队列和更多语言的沙箱支持。
- **示例库**：值传递 vs 引用传递、GC 可达性、不可变 String 与常量池、ArrayList 扩容、`equals` vs `==`、二维数组多游标。
- **查看器**：时间轴步骤缩略图、点击变量聚焦引用链、二维布局适配小屏。
- **数据层**：多文件源码、方法返回值展示（`MethodExitEvent` 可拿到返回值）、多线程切换。
- **语言适配器**：按 [adapters/README.md](adapters/README.md) 完善 Python（生成器、异常栈）、C（calloc/realloc、DWARF 类型）、JS（闭包环境）；再把 C / JS 接入在线沙箱；之后 C++ / Go / Rust 等。
- **形态**：Web 主产品稳定后，再做 VS Code 扩展薄壳（调用本地 adapter + Webview 复用 viewer）；IntelliJ 插件按需再评估。

## 开发与维护

- 适配器回归运行 `python scripts/test-adapters.py`、`node scripts/test-java.mjs` 和 `node scripts/test-js.mjs`。检测到 LLDB 与 cc 时，Python 测试还会执行真实的 C 用例。Java 和 JavaScript 测试分别启动 JDI 和 Node Inspector。
- 适配器变化后用对应的 `scripts/run*.sh` 重新采集样例。修改前端后运行 `node scripts/previews.mjs` 和 `node scripts/verify.mjs`。校验覆盖四种语言的引用和赋值事件、字节布局以及完整的内嵌 HTML。CI 在重新采集前、Pages 在打包前都会检查已提交的预览。
- 服务集成测试使用 `node server/test.mjs`。可通过 `MEMVIZ_PYTHON` 和 `JAVA_HOME` 指定本机 Python 和 JDK。
- 可选浏览器检查使用 `node scripts/test-browser.cjs`，需可解析的 Playwright 包。默认使用 Chromium，也可将 `MEMVIZ_BROWSER` 指向本地 Edge 或 Chrome 可执行文件。
- `.github/workflows/pages.yml` 在 `main` 分支更新后自动发布演示站到 GitHub Pages（`web/index.html` + `out/preview*.html` + 截图）。
- 欢迎提 Issue / PR；新增语言或运行时按"加一个 adapter 产出同一份 trace JSON"的方向扩展。
