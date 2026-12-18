---
kind: reference
id: resume-upload-from-server-offset
status: reviewed
reviewedAt: 2026-12-18
reviewMethod: independent-blind-review + reviewer recheck
domain: fullstack
authority: reference_advisory
sourceProject: tus/tus-js-client
sourceVersion: v4.3.1
sourceCommit: bf3337ce4921ed9103a085d258afc39cff2b4e7a
sourceLicense: MIT
sourceUrl: https://github.com/tus/tus-js-client
evidence: docs/reference-skills/evidence/R2.md
---

# 上传失败恢复：以服务端偏移为准，持久化续传身份

> `reference_advisory`：设计参考，默认非目标项目强制规范，采用前以目标项目契约为准；原项目测试不计入目标项目通过；本文未在本仓运行验证。

**适用条件**　传输可能中断或响应丢失；服务端能按资源报告「已接收偏移」并接受从该偏移续写（tus 1.0 或等价协议），对 `Upload-Offset` 做原子校验/并发锁并对资源鉴权；创建最好可幂等或对账，HEAD 瞬态错误策略已明确。一次性 multipart、无 offset 语义或不持久化上传状态时**不适用**。

## 可迁移决策

1. **恢复身份由服务端签发并持久化。** 创建成功拿到 `Location` 后才把上传 URL 与指纹写入 URL storage（浏览器默认 localStorage；Node 默认 `NoopUrlStorage` 不存，需显式 `FileUrlStorage`）；下次先 `findPreviousUploads()`，再由应用 `resumeFromPreviousUpload()`，不会自动续传。`removeFingerprintOnSuccess` 默认 `false`：完成后记录保留，`findPreviousUploads()` 会返回已完成条目，对已完成 URL 调 `start()` 时 `offset === length` 直接 `onSuccess`、不发字节。
2. **续传从服务端偏移出发。** 重试/恢复统一 `start()` → 有 URL 则 HEAD 读 `Upload-Offset` → 只发该偏移之后的 PATCH；本地 `_offset` 只认响应头，URL 已知时 PATCH 返回 409/423/5xx 也先重新 HEAD（创建 POST 失败则重试 POST）。`onProgress` 是 `bytesSent`，`onChunkComplete` 才是服务端 `bytesAccepted`；`onProgress` 也可能在响应落地时以服务端 offset 触发（L871），但断点/完成以响应头 offset 为准。**HEAD 自身非 2xx 的边界**：423 可重试；其余 4xx 清 URL storage，有 endpoint 时立即新建（无 endpoint 报错）；其余 5xx（有 endpoint）直接 `_createUpload()` 新建、**不重试 HEAD**，也不清 storage（`_urlStorageKey` 仍非空，新 URL 不覆盖旧记录）；仅网络异常入重试（`upload.js` L665-698、L734-735）。**瞬态 5xx 不能当作资源不存在**；要恰好一个须服务端幂等/对账，或改客户端策略先按预算重试 HEAD。
3. **重试预算按服务端确认的进展重置。** 默认 `retryDelays: [0,1000,3000,5000]`；只有服务端 offset 比上次尝试前前进才清零计数；其余 4xx（非 409/423）与离线不重试，耗尽才 `onError`。
4. **停止有两种语义。** `abort(false)` 仅停本地、保留资源与 URL 供续传；`abort(true)` 发 DELETE，收到 204 才删 URL storage。

## 尖锐反例与排除条件

- **「重试即幂等」是错的：创建 POST 不幂等。** POST 无稳定幂等键（`addRequestId` 只是每请求随机 UUID）；只有收到带 `Location` 的 2xx 才保存 URL。若服务端已创建资源但 201 响应丢失，重试会再 POST，留下重复/孤儿上传。原项目对创建重试只覆盖服务端 500，未见「已创建但响应丢失」用例。要「恰好一个」需服务端幂等键/去重，或可对账的临时资源 + TTL。
- **HEAD 返回 5xx/409 时不会「再试一次 HEAD」。** 有 endpoint 时除 423 外直接新建；5xx 不清 storage、新 URL 也不覆盖旧记录（L695-698、L921-925）。一次 503 就可能把续传变成「再建一个资源」，旧资源成孤儿且 storage 仍指旧 URL——该后果为路径推演（原项目无此测试）；要避免须服务端幂等/对账或改客户端 HEAD 策略。
- **已完成上传默认保留，可能被再次恢复而秒成功。** `removeFingerprintOnSuccess` 默认 false（L38、L532-536）；`findPreviousUploads()` 返回已完成条目、storage 不区分完成状态；对已完成 URL 调 `start()` 时 `offset === length` 直接 `onSuccess` 且不发字节（L721-727）。同名/size/lastModified 的新版本（如备份恢复保留 mtime）会被旧资源「秒成功」，新内容未上传（路径推演）。目标项目应显式 `removeFingerprintOnSuccess: true` 或只让用户选未完成上传；新版本应新建资源/用内容哈希区分。
- **指纹不是内容身份，URL 存储不按用户隔离。** **浏览器**默认指纹是 `name/type/size/lastModified/endpoint` 拼接；**Node** 默认：Buffer 为 `md5(前 64KB)+length+endpoint`，`fs.ReadStream` 为绝对路径+size+mtime+endpoint，其它输入为 null（都不是完整内容哈希，Node 尾部变化也可能碰撞——推断）。localStorage 按 origin 存储；同元数据不同内容或共享浏览器换用户都可能命中旧 URL。客户端 HEAD 也不比较服务端 `Upload-Length` 与本地 `_size`。须按用户/租户隔离、服务端鉴权 HEAD/PATCH，必要时用服务端内容哈希拒绝不匹配的续传。
- **无服务端偏移的资源不能照搬。** multipart POST 没有可续写资源；对象存储分片需自行持久化 uploadId 与各分片 ETag。照搬 HEAD/PATCH 通常 404/405/501，或只能整文件重传。

## 取舍与替代

服务端需持久化上传状态、偏移校验、并发锁与孤儿清理；要避免重复创建还需幂等创建/对账或 TTL；客户端多一次 HEAD 与指纹/URL 存储。小文件用一次性 POST + 幂等键 + 重试更简单；不改服务端时退化为重新选文件整传，代价是重传全部字节。

## 证据级别

- **直接观察**：`lib/upload.js`、`lib/browser/fileSignature.js`、`lib/node/fileSignature.js`、`lib/browser/urlStorage.js`、`lib/node/index.js`、`docs/api.md`。锚点：`upload.js`=`e98bd9463305`（L124-170、L456-523、L579-737、L864-884、L916-951、L997-1086）；`browser/urlStorage.js`=`ed4cbbdbe645`（L27-70）；`node/index.js`=`718ad0512eb5`（L10/L16/L41）。完整表见 [证据包 R2](evidence/R2.md)。
- **测试覆盖（仅阅读，未运行；未安装依赖，未运行 `test-node` 等脚本；不计入目标项目通过）**：续传 HEAD 5→PATCH 11（`test-common.js` L623-687）；POST 500→重试、PATCH 423/409→HEAD（L836-921）；进展后重置重试计数（L1233-1324）；storage 默认保留/显式删除/4xx 删除（`test-browser-specific.js` L125-154、L217-247）；真实 tusd 基本路径（`test-end-to-end.js` L10-75）；`abort(true)`→DELETE 及 423 重试（`test-terminate.js` L6-117）。
- **分析推断**：创建重复/孤儿、HEAD 5xx/409 触发重复新建、指纹碰撞、跨用户复用、长度不一致续写、已完成记录被新内容命中而秒成功均为路径推演；原项目未见对应测试。

## 目标项目待验证与最小独立验证

- 待核实：服务端是否支持并鉴权 HEAD/PATCH/终止、对 offset 原子校验/加锁；HEAD 瞬态错误策略；创建是否幂等或可对账；是否需内容哈希与 `removeFingerprintOnSuccess`；多实例锁与孤儿 TTL；后处理失败如何表达。
- **最小测试 1（偏移权威）**：11 字节上传；服务端收下前 5 字节后**丢弃响应/断开**（不是返回 5xx）；恢复后断言**客户端请求序列** POST→PATCH→HEAD(offset=5)→PATCH。**预期**：先 HEAD 得 offset=5，再 PATCH 只发 bytes[5..11]，最终字节等于原文件。**失败判据**：未 HEAD 即续发、从 0 或 11 重发、最终内容不等。
- **最小测试 2（创建丢失）**：假服务端收到 POST 即创建资源、随后丢弃 201 响应；客户端重试。**预期**：启用服务端幂等键/对账后资源数为 1 且可追踪（或至少 1 个可按 TTL 清理的孤儿）；客户端序列为 POST(201 丢失)→再次 POST（tus 无稳定幂等键）。**失败判据**：出现 2 个资源且至少 1 个无法追踪/清理，或无限重试。
- **最小测试 3a（跨用户）**：用户 A 上传后，同浏览器用户 B 调 `findPreviousUploads()`；**预期**：B 拿不到 A 的 URL（按用户隔离 storage），即使拿到，B 的 HEAD/PATCH 被服务端 401/403 拒绝。**失败判据**：B 成功续写 A 的会话（序列：A POST→PATCH；B findPreviousUploads→HEAD→PATCH）。
- **最小测试 3b（内容变化/已完成记录）**：同名/同 type/同 size/同 `lastModified`、内容不同（或注入自定义 fingerprint）；首个上传已完成且 `removeFingerprintOnSuccess` 为默认/false，第二次经 `findPreviousUploads()`→`resumeFromPreviousUpload()`→`start()`。**预期**：新内容产生新字节/新资源，或被内容哈希明确拒绝；**失败判据**：立即 `onSuccess`、不发 PATCH，旧内容未变（客户端序列 POST→PATCH→onSuccess→HEAD→秒成功）。
- **补测（HEAD 一次 503）**：恢复时的 HEAD 返回一次 503。**预期**：不产生第二个资源（或旧资源可追踪并清理）；**失败判据**：直接新建致两个资源、旧资源不可追踪且 storage 仍指旧 URL。
