# 个人云盘存储 Spec

个人云盘沿用 [SolidFS](solidfs-spec.md) 的文件权威、按需加载和提交语义。首版扩展普通 Pod 文件的存储能力，使托管部署可以用 R2 保存冷文件，自部署可以使用用户挂载的磁盘。

## 文件归属

| 文件 | 权威位置 |
| --- | --- |
| SolidFS line-access 文件，例如源码、Markdown、Turtle | 服务端本地持久盘。可以另做冷备，权威正文留在本地。 |
| 适合冷层的其他资源文件，例如照片、视频、压缩包 | 按部署和资源策略存入冷层。工具按需加载到本地。 |

资源策略沿用 SolidFS 的访问语义。文件大小可以辅助决定普通文件的放置位置；line-access 文件始终遵守其本地权威契约。每个资源的已提交版本只有一个权威位置。本地工作副本、读取缓存和冷备不参与权威判定。

## 部署与资源访问

- 托管部署可通过现有 S3 兼容访问层使用 R2。自部署可配置一个专用目录作为冷层，该目录由部署者挂载并管理。两种后端遵守同一套资源读写契约。
- 自部署未配置冷层目录时沿用现有存储配置。配置了挂载盘后，如果挂载不可用，涉及该冷层的操作要明确失败，避免写入宿主机上未挂载的同名目录。
- 客户端继续使用 Pod URL。服务端先按 Pod 规则授权，再读取正文。对象后端可在授权后签发短期下载 URL，磁盘后端通过服务端返回内容。
- 冷盘目录属于服务内部存储，其磁盘路径不进入资源 URL。路径解析必须限制在对应存储根与 Pod 的范围内。

## 写入与恢复

- 新文件按所属类别写入其权威后端。冷层写入确认后才报告该版本提交成功。目录索引、冷备和本地缓存都不能代替这个确认。
- 工具修改已加载的冷层文件时，工作副本在提交完成前必须可恢复。提交沿用 SolidFS 的源版本检查，版本冲突时保留本地修改，供后续处理。
- 对已有且符合冷层条件的普通资源，迁移时先复制并验证目标正文，再按源版本切换权威位置，最后回收旧副本。复制、切换失败或发生并发修改时，原权威版本仍可读，迁移可重试。首版不定义自动温度评分和后台淘汰策略。
- 冷层暂时不可用时，保留资源位置和版本记录，恢复后可重试。删除与迁移恢复必须遵守现有版本及删除记录，防止过期副本重新成为可见资源。

## 验收

1. 托管 R2 和自部署挂载盘各验证一次普通文件上传、读取和删除，确认内容确实落在对应冷层，访问始终通过同一 Pod URL 和权限模型。
2. 上传 line-access 文件，验证其权威正文仍在服务端持久盘，并可由 SolidFS 直接读取。
3. 模拟冷盘缺失、写入中断和版本冲突，验证系统不误报成功、不覆盖并发修改，且已提交的版本仍能从其权威位置恢复。
4. 迁移一个符合条件的已有普通资源，验证切换前后正文、Pod URL 和访问权限一致。覆盖中途失败和重试场景。

### 自部署挂载配置

Linux 部署将专用存储卷挂入服务容器，并设置 `XPOD_COLD_DISK_MOUNT`
为容器内的绝对挂载点，例如 `/mnt/xpod-cold`。只有部署者知道冷层卷挂在
哪里，因此该路径无法从现有 Pod 根目录推导。该卷应由 Xpod 专用并赋予服务用户
写入权限。挂载点自身应为独立的卷根目录。

### 迁移已有普通文件

先通过已认证的 HEAD 请求获取文件当前的强 ETag，再向相同 Pod URL
发送空正文 PUT，设置 `Content-Type: application/vnd.xpod.cold-migration`
及 `If-Match: <HEAD 返回的 ETag>`。调用方需要该资源的正常 PUT 权限。
成功返回 204，响应可携带本次提交的 ETag。若资源版本已变化，返回 412，
应重新读取元数据后再决定是否继续迁移。

### 后端验收命令

- Linux 冷盘正文：在专用测试挂载点上运行
  `XPOD_TEST_COLD_DISK_MOUNT=/mnt/xpod-cold-test bun test tests/acceptance/cold-disk-objects.bun.ts`。
- Linux 冷盘经 Pod HTTP：在已构建的工作树运行
  `XPOD_TEST_COLD_DISK_MOUNT=/mnt/xpod-cold-test XPOD_RUN_INTEGRATION_TESTS=true bun x --no-install vitest run tests/integration/AgentDirectoryProtocol.integration.test.ts -t 'serves versioned cold files'`。
- R2 正文：向进程注入专用测试 bucket 的现有 `CSS_MINIO_*` 配置，再运行
  `XPOD_TEST_R2=1 bun x --no-install vitest run tests/storage/cold-file-objects.test.ts`。
  用例仅创建随机测试对象，并在测试结束时清理。

## 网盘后端统一接口

Xpod 服务端直接调用后端。挂载盘、Google Drive、百度网盘、通用 WebDAV 以及后续可验证的腾讯微云适配器共用正文存储契约 `ColdFileObjects`，并通过 `src/storage/accessors/ColdFileBackendRegistry.ts` 的 `registerColdFileBackend` / `resolveColdFileBackend` 统一注册与选择，不在 `MixDataAccessor` 内散落后端分支。所有已配置的外部冷存储后端互斥，同一实例只能启用一个；S3 仅在未配置任何外部后端时作为回退。真实 R2 从验收矩阵移除。

- 写入接收正文流，成功后返回后端对象引用。读、删接收该引用。引用至少绑定后端类型、连接 ID 和对象 ID。挂载盘可从部署配置派生连接标识。网盘账号变更必须建立新连接，已提交文件继续指向原连接。
- 每次写入创建新对象。正文存在且校验通过后切换 Pod 权威位置。迁移、覆盖和删除继续复用 Pod 版本与授权；服务端读取或转发私有正文。短期下载链接按后端能力提供。
- Google Drive 使用官方 REST API。程序按已授权连接创建文件，保存返回的 `fileId`，按 ID 读取和删除。验收须覆盖外部修改、删除或撤销授权后不会把其他对象当成权威正文。
- 腾讯微云适配器须验证官方服务端授权、稳定对象标识、正文读写及删除。接口未确认前不启用该后端。账号授权和加密凭据复用现有机制，由网盘适配器取得授权后调用文件 API。

### 适配器契约

参考 [OpenDAL 能力声明](https://opendal.apache.org/docs/rust/opendal/services/struct.Gdrive.html)和 [rclone 后端能力表](https://rclone.org/overview/)。Xpod 用 Pod 资源维护目录和路径，正文适配器以对象 ID 寻址。Google Drive 允许同目录同名，文件名和路径不能用于重新定位已提交对象。

```ts
interface DriveObjectRef {
  connectionId: string;
  objectId: string;
  revision?: string;
  size: number;
  sha256: string;
}

interface DriveBackend {
  create(input: {
    operationId: string;
    body: Readable;
    contentType: string;
    size?: number;
  }): Promise<DriveObjectRef>;
  open(ref: DriveObjectRef): Promise<Readable>;
  remove(ref: DriveObjectRef): Promise<void>;
}
```

- 后端注册表按已验证的连接类型绑定适配器。连接 ID 绑定 Pod 用户和外部账号，令牌轮换不改变连接 ID。换账号建立新连接。对象引用和操作记录由服务端管理。
- `create` 确认正文后才返回引用。操作 ID 用于重试时查找已上传对象，上传结果不确定时先对账。适配器可以按声明的能力使用分块上传或有界暂存。
- `open` 必须读取记录的版本。后端只能读当前版本时，适配器需用条件读取或先暂存校验再交付，避免把外部改写当作原正文。授权失效、正文缺失、版本冲突和临时不可用应能区分。
- `remove` 按精确对象引用幂等回收。Pod 权威位置更新后，由持久清理任务重试回收旧对象。
- Range、短期下载 URL、断点续传和变更通知属于可选能力。目录、改名、文件分享和权限由 Pod 处理，基础适配器无需提供这些操作。

### 华为 NAS 本机部署（待机型验证）

Xpod 直接运行在 NAS 上，无需另一台服务器或 SMB 共享。先确认目标型号、系统版本、CPU 架构及运行自定义服务的能力。若支持兼容的 Linux 容器，将 NAS 本机的服务数据目录和冷文件专用目录分别绑定到容器内。将 `XPOD_COLD_DISK_MOUNT` 设为容器内冷文件挂载点，例如 `/mnt/xpod-cold`。两者可位于同一存储池，此时仅实现逻辑分层。

启动前确认 NAS 数据卷已就绪，避免在空挂载目录上建立绑定。验收时检查 line-access 文件留在服务数据目录、媒体正文写入冷目录、重启后仍可通过原 Pod URL 读取及删除。卸载测试卷后验证冷层操作失败且无本地误写。冷目录需支持文件同步、同目录 rename 和删除。

[华为家庭存储插件说明](https://consumer.huawei.com/cn/support/content/zh-cn15916694/) 未确认可运行自定义容器。若目标华为家庭存储无法直接运行 Xpod 容器，可先在宿主机上将其通过 SMB 挂载为本地目录，再把该挂载点作为 `XPOD_COLD_DISK_MOUNT` 传入 Xpod 服务（遵循上述独立挂载点校验，避免未挂载时误写宿主机目录）。具体验收以目标机型为准。

#### 在支持 Docker Compose 的 NAS 上运行

使用[本机部署模板](../docker-compose.nas.yml)。准备两个互不嵌套、仅供 Xpod 使用的可写目录。示例路径和域名需按实际环境替换。镜像须包含本分支改动并匹配 NAS 架构，可在有构建环境的机器上构建后导入 NAS。

```sh
export XPOD_IMAGE=xpod:personal-cloud-drive
export CSS_BASE_URL=https://pod.example.org/
export NAS_DATA_DIR=/volume1/xpod/data
export NAS_COLD_DIR=/volume1/xpod/cold
docker compose -f docker-compose.nas.yml config --quiet
docker compose -f docker-compose.nas.yml up -d
```

模板采用独立身份服务。将 NAS 本机的 HTTPS 反向代理指向 `127.0.0.1:5737`，保留原始 Host。该端口仅监听回环地址。Compose 禁止自动创建源目录，但无法识别挂载前已存在的同名目录。应在 NAS 启动顺序中确保卷先于容器就绪。

### Google Drive

当前支持自部署实例共用一个 Google 账号。每次写入新建二进制文件，使用 [appDataFolder](https://developers.google.com/workspace/drive/api/guides/appdata) 隐藏存储，Google Drive 网页文件列表中不可见。清除应用数据会丢失正文。保留原账号和 OAuth 项目，备份 Pod 元数据与正文。切换后端前需迁移已有数据。

1. 在 Google Cloud 项目启用 Drive API，创建桌面 OAuth 客户端。使用独立配置目录执行 [gcloud 授权](https://docs.cloud.google.com/sdk/gcloud/reference/auth/application-default/login)，避免覆盖日常凭据。

   ```sh
   export CLOUDSDK_CONFIG="$(mktemp -d)"
   gcloud auth application-default login --client-id-file=clientid.json --scopes=https://www.googleapis.com/auth/drive.appdata
   chmod 600 "$CLOUDSDK_CONFIG/application_default_credentials.json"
   ```

2. 将生成的授权 JSON（含 client_id、client_secret、refresh_token）保存在服务私有目录，容器只读挂载到 /run/secrets/drive.json。设置 `XPOD_GOOGLE_DRIVE_CREDENTIALS=/run/secrets/drive.json`。这是实例级密钥文件路径，现有磁盘路径无法表达 OAuth 授权。不要将凭据放入 Pod 文件目录或镜像。使用 NAS 模板时移除 XPOD_COLD_DISK_MOUNT 和对应冷盘绑定。
3. 先用专用测试账号在本地验证。以下命令会在该应用目录新建并删除一个随机测试文件。

   ```sh
   XPOD_TEST_DRIVE_FILE="$CLOUDSDK_CONFIG/application_default_credentials.json" bunx vitest run tests/storage/google-drive.test.ts
   ```

上传会暂存正文并以单个 PUT 完成 resumable 会话，下载会暂存并验证 SHA-256。为并行传输预留足够临时空间。当前未实现中断续传、孤儿文件对账及按 Pod 独立授权。

### 百度网盘 OpenAPI

使用百度网盘官方 `xpan` OpenAPI（`openapi.baidu.com`、`pan.baidu.com`、`d.pcs.baidu.com`），通过应用沙箱路径 `/apps/<app_name>/xpod/cold-files/v1/<sha256(resource)>-<uuid>` 存储不可变对象。每次写入生成独立 UUID 并使用 `rtype=0`，避免静默覆盖其他对象。

1. 在百度网盘开放平台创建应用并完成 OAuth 授权，准备凭据 JSON（包含 `client_id`、`client_secret`、`refresh_token`、`app_name`）。`app_name` 会校验防路径穿越（拒绝空串、`/`、`\`、`..` 及控制字符）。
2. 将凭据文件保存在服务私有目录并设置 `0600` 权限，挂载到容器后设置 `XPOD_BAIDU_NETDISK_CREDENTIALS=/run/secrets/baidu-netdisk.json`。若百度在刷新时轮换 `refresh_token`，适配器会先更新内存态，再 best-effort 原子写回凭据文件；只读挂载（`EROFS` / `EACCES`）会优雅忽略写入错误且不输出明文凭据。
3. 上传执行官方三步协议：`precreate` → `superfile2`（4 MiB 分片 + MD5 `block_list`）→ `create`，返回绑定版本 `v1.<fs_id>.<sha256>.<binding>`。下载经 `filemetas` 获取 `dlink` 后带 `User-Agent: pan.baidu.com` 请求，并手动校验重定向：仅允许 HTTPS 且主机名匹配 `*.baidu.com`、`*.baidupcs.com`、`*.bdstatic.com`；正文暂存到 `0600` 临时文件并校验 SHA-256 后交付。删除经 `filemetas` 查出 `path` 后调用 `filemanager?opera=delete`，缺失 `fs_id` 视为幂等成功。
4. 可用专用测试账号运行真机测试（默认跳过）：

   ```sh
   XPOD_TEST_BAIDU_NETDISK_FILE=/path/to/baidu-netdisk.json bunx vitest run tests/storage/baidu-netdisk.test.ts
   ```

### 通用 WebDAV

基于标准 RFC 4918 WebDAV 协议，一套适配器可接入坚果云、阿里云盘官方 WebDAV（三方权益包）、群晖/绿联/飞牛/威联通 NAS 以及 OpenList。对象布局为 `<baseUrl>/xpod/cold-files/v1/<2-hex-shard>/<sha256(resource)>-<uuid>`。

1. 准备凭据 JSON（包含 `url`、`username`、`password`，可选 `rootPath` 和 `allowInsecureHttp`），保存在服务私有目录并设置 `0600` 权限，设置 `XPOD_WEBDAV_CREDENTIALS=/run/secrets/webdav.json`。
2. **默认强制 HTTPS**：仅当目标主机为 `127.0.0.1` / `localhost`（本地测试）或显式设置 `allowInsecureHttp: true`（受信任局域网 NAS 内网场景）时才允许 `http:`。请勿在公网环境中开启 `allowInsecureHttp`，以免 Basic Auth 凭据与正文被明文传输。
3. 上传前按需通过 `MKCOL` 递归创建父目录（`201`/`405`/`301` 视为就绪，遇 `409` 向上递归至 `<baseUrl>` 封顶）；正文先暂存 `0600` 临时文件计算 `size` 和 SHA-256 再 `PUT`（`redirect: 'error'`），返回绑定版本 `v1.<uuid>.<sha256>.<binding>`。下载以 `GET`（`redirect: 'error'`）暂存并校验 SHA-256 后返回流。删除调用 `DELETE`，`200`/`204`/`404` 均视为幂等成功。
4. 可用专用测试 WebDAV 服务运行真机测试（默认跳过）：

   ```sh
   XPOD_TEST_WEBDAV_FILE=/path/to/webdav.json bunx vitest run tests/storage/webdav-cold-objects.test.ts
   ```
