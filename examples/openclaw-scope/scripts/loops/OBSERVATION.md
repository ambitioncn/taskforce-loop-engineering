# 大工作区变更校验（操作员）

0.16.38、0.16.39、0.16.40、0.16.41、0.16.42、0.16.43、0.16.44、0.16.45、0.16.46、0.16.47、0.16.48、0.16.49、0.16.50、0.16.51、0.16.52 和 0.16.53：包装器使用 configs/loops/queues/agent-tasks.json。非 Git 默认 5000 文件 / 32 MiB；显式 progress 上限 20000 / 128 MiB。任一侧不完整即无法证明声明。共享队列范围不固定，不能把某个项目的白名单永久套给所有任务。

在工作区根目录，可信操作员于修改前后分别运行（示例路径按实际替换）：

```sh
D=$(mktemp -d /tmp/loop-proof.XXXXXXXX)
node scripts/loops/observe-scope.mjs before "$D/base.json" projects/example/src projects/example/dist/output.js
# 完成受控修改，另行运行项目测试；避免并发写入。
node scripts/loops/observe-scope.mjs after "$D/base.json" projects/example/src/main.js projects/example/dist/output.js
```

前一次输出的 progress 是官方队列配置顶层字段，只有在另行批准、范围固定的专用队列才采用，须覆盖全部交付及可能变化路径，预留增长空间；dist 产物逐文件列出。检查 observed 数量，空基线只适合预期新建。工具直接使用 loop-scope/installation.mjs 配置的 npm 前缀，不会将 PATH 中的 Doctor 包装器误认为 npm 包。升级后核对版本并复测，内部模块并非稳定 API。基线含路径和摘要，放在可信私有目录，不交给执行者修改。

后一次仅列本轮声明的现存普通文件；逐项核对，不证明未声明文件、删除、作者身份或功能正确。退出非零不得当作成功。该证据不注入原生验收，不修复历史快照，不可事后补造基线；仍需原生观察与验收。未修改共享配置或任务状态。
