// Fresh entry PATH + release URL：预设是热加载的，同路径 .mjs 会命中 Node ESM 缓存。
// 20261207：ssh 远端脚本工具（脚本走 stdin，Windows 走 -EncodedCommand）。
// 20261207b：加远端看门狗（POSIX timeout --signal=KILL / Windows taskkill /T /F）。
export { name, inject, apply, buildInvocation, middleTruncate, cleanClixml, watchdogSeconds, REMOTE_TIMEOUT_EXIT_CODE } from './ssh-remote.mjs?release=20261207-ssh-watchdog2'
