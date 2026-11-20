'use strict';
/**
 * chrome UI preload — 只暴露最小的桥，供 renderer 与主进程通信。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jb', {
  invoke: (channel, payload) => {
    const allowed = [
      'app:info', 'app:openExternal', 'app:openLog',
      'chrome:layout', 'chrome:focus', 'menu:popup', 'win:minimize', 'win:maximize',
      'tabs:action', 'tabs:get',
      'space:get', 'space:switch', 'space:lockStatus', 'space:setPin', 'space:removePin', 'space:setHello',
      'bookmarks:list', 'bookmarks:add', 'bookmarks:remove',
      'history:list', 'history:remove', 'history:clear',
      'passwords:list', 'passwords:add', 'passwords:remove', 'passwords:reveal', 'passwords:fill',
      'scripts:list', 'scripts:source', 'scripts:importFile', 'scripts:importSource', 'scripts:toggle', 'scripts:remove',
      'import:scan', 'import:run', 'import:bookmarksFile', 'import:passwordsFile',
      'settings:get', 'settings:set',
      'sync:getState', 'sync:startServer', 'sync:stopServer', 'sync:startDiscovery', 'sync:stopDiscovery',
      'sync:connect', 'sync:selectPeer', 'sync:pull', 'sync:push', 'sync:setVault', 'sync:generatePassphrase',
      'adblock:stats', 'adblock:fetchEasyList', 'adblock:removeEasyList',
      'sniff:list', 'sniff:rescan', 'sniff:action',
      'downloads:list', 'downloads:open', 'downloads:show', 'downloads:cancel', 'downloads:clearFinished', 'downloads:chooseDir',
      'find:start', 'find:stop',
    ];
    if (!allowed.includes(channel)) return Promise.reject(new Error('channel not allowed: ' + channel));
    return ipcRenderer.invoke(channel, payload);
  },
  on: (channel, cb) => {
    const allowed = ['tabs:state', 'sync:state', 'theme:changed', 'downloads:state', 'sniff:state', 'chrome:fullscreen', 'chrome:command', 'chrome:menu', 'find:result'];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_, payload) => cb(payload));
  },
});
