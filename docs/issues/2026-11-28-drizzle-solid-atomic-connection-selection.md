# drizzle-solid 多行选择的原子替换

同一连接的选择由一个标记和同文档的若干模型链接组成。替换时，其他读者必须读到完整的旧选择或完整的新选择。删除旧链接后写入新链接失败，会误把该连接视作明确禁用了所有模型。

在 Xpod 使用的 drizzle-solid 0.3.26 中，`PodDatabase.transaction` 调用 `PodAsyncSession.transaction`，后者只调用回调并返回其结果。把删除、插入和一次有意的异常放在同一回调中，异常不能撤销已发出的远端写入。`upsertResourceWithDocument` 也分两次发出文件和 RDF 写入，且失败后补偿删除文件，无法保留被覆盖的旧版本。

需要 ORM 提供按资源条件替换一个 RDF 文档内多类实体的接口，支持一次提交及 ETag 冲突，保留无关 RDF。现阶段仅这个独占的选择文档使用临时适配。实体及链接由 ORM 根据共享 schema 编译，读取走 ORM，提交使用一个带条件的 Solid PUT。
