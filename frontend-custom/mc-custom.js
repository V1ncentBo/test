/* ===========================================================
   智能监控平台 · 前端定制脚本（mc-custom.js）
   ------------------------------------------------------------
   本文件由 tools/_custom_extract.py 从生产 index.html 抽取，
   是 2026-07 ~ 2026-09 所有前端热修的**唯一脚本来源**。
   包含：侧栏注入(监控中心/资源管理层级)、路由-权限门控、
        账号组件、注入页生命周期(enter/destroy)、
        设备管理三卡(MC-MACH-STATS)、账号管理高亮修复、
        注入页加载期的点击意图补做(_pending)。
   ⛔ 不要再直接改 index.html —— 一切改动进这里。
   由 tools/apply_custom.py 在「前端全量重建后」一键缝回 dist。
   =========================================================== */
/* ====ASSET-BODY-BEGIN==== */
/* ══ 主 IIFE：侧栏注入/权限门控/账号组件/注入页生命周期 ══ */
  (function () {
    'use strict';
    var ROOT_ID = 'res-main-root';
    var _active = '';
    var _busy = false;
    /* _routing：goRoute() 正在用 it.click() 驱动原生路由。capture 入口据此放行，
       否则那个 click 会被自己再拦一次（自调用）。 */
    var _routing = false;
    /* 注入页内联脚本在 document 上注册的监听器台账（记账见 enter()，摘除见 destroy()） */
    var _injLs = [];
    /* 注入页登记的清理函数（见 window.__REG_DESTROY__）：destroy() 时统一调用并清空。
       用注册表而非硬编码名单 —— 避免新增注入页时漏登导致定时器/监听器泄漏。 */
    var _destroyHooks = [];
    /* 注入页「世代号」：每次 destroy() 自增。用于丢弃上一世代注入页的迟到回调
       （见 installPageGuard）—— 那些回调引用的 DOM 已被清空，写它必然抛 null 错。 */
    var _injGen = 0;
    function releaseInjectedListeners() {
      if (!_injLs.length) return;
      _injLs.forEach(function (l) { try { document.removeEventListener(l[0], l[1], l[2]); } catch (e) {} });
      _injLs = [];
    }
    /* 注入页 fetch 期间收到的切换意图：记住最后一次，加载完立刻补做。
       ⚠ 不要直接 return 丢弃（2026-09-09 修复）：冷启动/慢网时 admin-users.html
       可能加载 >2s，此时用户点别的目录会毫无反应 —— 表现为"点不动"。 */
    var _pending = null;
    function flushPending() {
      if (!_pending) return;
      var p = _pending; _pending = null;
      if (p === _active) { afterBusySyncUser(); return; } // 已经落在这一页了：别把刚加载好的页再 toggle 关掉
      switchTo(p);
    }
    /* 连点补做后，若最终停在账号管理页，手工高亮必须仍在（_stress_pending T3 曾因
       toggleRc/markSub 的 clearNavActive 把高亮摘掉而偶发 hl=[]）。幂等、无副作用。 */
    function afterBusySyncUser() {
      if (_active === 'admin-users') { try { setHl(userItem()); } catch (e) {} }
    }
    var _saved = null;
    var _obs = null, _obsSide = null;

    /* ---- 注入页加载「防卡死」三件套（2026-09-17 修「点目录整页卡住」）----
       旧实现：enter() 先把 .main-area 的全部子节点 display:none、并显示空的注入容器，
       然后 fetch(注入页 HTML) —— 而那个 fetch **既无超时也无 abort**。只要连接假死
       （既不 resolve 也不 reject），_busy 就永远为 true：
         · 主区停在「空白」态（原内容已隐藏、注入容器还是空的）
         · switchTo() 把之后的**每一次**点击都塞进 _pending 且永不执行
       实测复现：挂起该请求后主区空白、点「数据库/账号管理」全无反应、等 12s 不自愈。
       修法：① AbortController + 超时；② _busy 看门狗（超时即 abort + destroy + 补做待办）；
             ③ 加载代号 _gen —— 过期回调一律丢弃，避免旧请求的 .catch 把新导航拆掉。 */
    var ENTER_TIMEOUT = 6000;
    var _gen = 0;
    var _abort = null;
    var _busyT = 0;
    function endBusy() {
      _busy = false;
      if (_busyT) { clearTimeout(_busyT); _busyT = 0; }
      _abort = null;
    }

    var _devItem = null;
    function devItem() {
      if (_devItem && _devItem.isConnected) return _devItem;
      _devItem = null;
      var items = document.querySelectorAll('.sidebar-nav .nav-item');
      for (var i = 0; i < items.length; i++) {
        if (items[i].dataset.rcDev) { _devItem = items[i]; return _devItem; }
      }
      for (var i = 0; i < items.length; i++) {
        if (items[i].classList.contains('mc-sub') || items[i].classList.contains('rc-sub') || items[i].classList.contains('mc-parent')) continue;
        if (/设备管理|监控中心/.test(items[i].textContent || '')) { _devItem = items[i]; return _devItem; }
      }
      return null;
    }
    // 设备管理 → 监控中心（SPA 原生菜单，运行时改文本）
    function renameDevItem() {
      var items = document.querySelectorAll('.sidebar-nav .nav-item');
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it.classList.contains('mc-sub') || it.classList.contains('rc-sub') || it.classList.contains('mc-parent')) continue; // 注入项跳过
        if (/设备管理/.test(it.textContent || '')) {
          var lbl = it.querySelector('.nav-label');
          if (lbl) lbl.textContent = '监控中心';
          it.dataset.rcDev = '1';
          return;
        }
      }
    }
    function makeSub() {
      var a = document.createElement('a');
      a.className = 'nav-item res-sub';
      a.id = 'res-cmdb-sub';
      /* ⛔ 2026-11-16：**不再给 href / onclick** —— 它是分组标题，和「智能分析」一样只有字。
         原来 href='javascript:void(0)' + onclick=toggleRc() 意味着点这个「标题」会切页签，
         既违反直觉，也会让它被当成可点导航项。 */
      a.setAttribute('data-navhead', '1');
      a.setAttribute('role', 'presentation');
      a.innerHTML = '<span class="nav-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg></span><span class="nav-label">资源管理</span><span class="rc-arrow"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></span><span class="nav-active-bar"></span>';
      return a;
    }
    function ensureSub() {
      var ex = document.getElementById('res-cmdb-sub');
      /* ⛔ 2026-11-16：现存节点若是旧版建的（带 href + onclick=toggleRc）也要归一化成纯标题 */
      if (ex) {
        ex.setAttribute('data-navhead', '1');
        if (ex.hasAttribute('href')) ex.removeAttribute('href');
        if (ex.onclick) ex.onclick = null;
      }
      var di = devItem();
      if (!di || ex) return;
      di.insertAdjacentElement('afterend', makeSub());
      ensureRcSubs();
    }
    // 清除 SPA 其它菜单项的 active 态（进入资源中心时设备管理不该亮着）
    function clearNavActive() {
      document.querySelectorAll('.sidebar-nav .nav-item').forEach(function(it) {
        if (it.id !== 'res-cmdb-sub') {
          it.classList.remove('active', 'router-link-active', 'router-link-exact-active');
        }
      });
    }
    /* 注入页 → 是否属于「资源管理」族：只有这些页才点亮资源管理父级。
       账号管理(admin-users) 等独立注入页不再误点亮资源管理（2026-09-08 修复） */
    var RC_PAGES = { 'admin-options': 1, 'resources': 1, 'cabinets': 1, 'physical': 1, 'filelib': 1, 'portmap': 1 };
    /* 手工高亮：账号管理点开的是注入页，原生路由并未跳转，Vue 不会给它 active，
       需要我们自己加/摘（_hlEl 保存元素引用，Vue 重渲染后可重新定位） */
    var _hlEl = null;
    function setHl(el) {
      if (_hlEl && _hlEl !== el) mcActiveClasses(_hlEl, false);
      _hlEl = el || null;
      applyHl();
    }
    function applyHl() {
      if (!_hlEl) return;
      if (!document.contains(_hlEl)) _hlEl = userItem(); // Vue 重渲染替换节点后重新定位
      if (!_hlEl) return;
      /* 账号管理是注入页：原生路由并未跳转，Vue 不会摘掉上一个原生目录项的高亮
         （AI 分析/数据报表/通知设置/部署指南的 router-link-active 会滞留）→ 这里统一清场。
         注入项不动：rc-sub 归 __RC_SET_ACTIVE__，mc-sub/mc-parent 归 syncMcActive，res-sub(父级) 归 markSub。 */
      document.querySelectorAll('.sidebar-nav .nav-item').forEach(function (it) {
        if (it === _hlEl) return;
        if (it.classList.contains('rc-sub') || it.classList.contains('mc-sub') ||
            it.classList.contains('mc-parent') || it.classList.contains('res-sub')) return;
        mcActiveClasses(it, false);
      });
      mcActiveClasses(_hlEl, true);
    }
    function markSub() {
      var s = document.getElementById('res-cmdb-sub');
      var rcOn = !!RC_PAGES[_active];
      if (s) {
        /* ⛔ 2026-11-16：分组标题不点亮（原来是 s.classList.toggle('active', rcOn)），
           否则它会被「按 .nav-item.active 统计当前页」的代码当成导航项识别出来。 */
        mcActiveClasses(s, false);
        if (rcOn) { setHl(null); clearNavActive(); } // 仅资源管理族：清掉其它项（含账号管理）
      }
      syncMcActive(); // 注入页开合/路由切换时同步监控中心子项的强调态
      syncUrl(); // URL 与注入页状态同步（/u/<page> 直达、可刷新可分享）
    }

    /* ---- URL 深链（2026-09-09）：注入页 = /u/<page>，刷新不丢、URL 可分享 ----
       用 replaceState 而非 pushState：不惊动 Vue router（它不认识这些路径）。
       刷新时 Vue router 遇未知路径只影响 router-view，外壳/侧栏照常渲染，
       我们再由 maybeDeepLink 恢复注入页。 */
    var DEEP_PAGES = ['admin-users', 'admin-options', 'resources', 'cabinets', 'physical', 'db-monitor',
                      'sla-monitor', 'topology', 'capacity', 'maintenance', 'filelib', 'portmap'];
    function syncUrl() {
      try {
        var want = _active ? '/u/' + _active : '/';
        if (location.pathname !== want) history.replaceState(null, '', want);
      } catch (e) {}
    }
    var _deepLinked = false;
    function maybeDeepLink() {
      if (_deepLinked) return;
      var m = /^\/u\/([a-z][a-z0-9-]*)$/.exec(location.pathname);
      if (!m) { _deepLinked = true; return; }
      var page = m[1];
      if (DEEP_PAGES.indexOf(page) < 0) { _deepLinked = true; return; }
      if (!_acctState) return; // /me 未回：由 watchSide 观察器/回调再试
      _deepLinked = true;
      if (page === 'admin-users') {
        if (_acctState.role !== 'admin') return; // 非 admin 不自动开
        if (!_active) openUserMgmt(); // 走 openUserMgmt：带上账号管理的手工高亮
        return;
      }
      if (_active) return;
      window.__RC_TAB__ = 'overview'; // 资源族页恢复时明确落在资源总览（与手动点入一致）
      switchTo(page);
    }

    /* ---- 资源管理二级子项（主站左侧栏） ---- */
    var _rcOpen = false;
    var _mcOpen = false;
    var RC_SUBS = [
      {k:'overview', label:'资源总览', perm:'overview'},
      {k:'resources', label:'资源台账', perm:'resources'},
      {k:'physical', label:'硬件台账', perm:'physical'},
      /* 2026-11-02：工位网口图（独立静态页 portmap.html，走 page 分支 switchTo）。
         与硬件台账解耦，仅复用 physical 权限位。 */
      {k:'portmap', label:'工位网口图', perm:'physical', page:'portmap'},
      /* 2026-11-05：机房机柜上移到项目管理之前（用户要求调整侧栏顺序） */
      {k:'cabinets', label:'机房机柜', perm:'cabinets'},
      {k:'proj', label:'项目管理', perm:'proj'},
      {k:'owner', label:'负责人', perm:'owner'},
      /* 2026-09-18：运维文件库（镜像/服务包上传下载审计）。
         后端 /api/files/* 独立路由；页面 filelib.html 独立静态页。 */
      {k:'filelib', label:'运维文件库', perm:'filelib', page:'filelib'}
    ];
    /* 监控中心二级子项（需求①：监控详情/告警日志挂监控中心，不挂资源管理）
       2026-09-16：删除「监控详情」子项 —— 设备管理页新增的「列表/卡片」视图已完全覆盖该列表页功能；
       设备详情 /monitor/<id> 仍从设备管理的「详情」按钮进入（见 MC-MACH-VIEW 的代理跳转）。 */
    var MC_SUBS = [
      {k:'home', label:'监控总览', route:'/', perm:'dashboard'},
      {k:'dev', label:'设备管理', route:'/machines', perm:'machines'},
      {k:'db', label:'数据库', page:'db-monitor', perm:'dbs'},
      /* 2026-09-17 新增分析层页面（后端 /api/advanced/* 早已就绪、此前无入口） */
      {k:'sla', label:'SLA 看板', page:'sla-monitor', perm:'dashboard'},
      {k:'topo', label:'服务拓扑', page:'topology', perm:'machines'},
      {k:'cap', label:'容量预测', page:'capacity', perm:'machines'},
      {k:'maint', label:'维护窗口', page:'maintenance', perm:'machines'},
      /* 2026-09-22 需求：把「告警日志」移动到「维护窗口」下面（调整目录栏顺序） */
      {k:'alerts', label:'告警日志', route:'/alerts', perm:'alerts'}
    ];
    function applyRcOpen() {
      document.querySelectorAll('.sidebar-nav .rc-sub').forEach(function(a) {
        a.style.display = _rcOpen ? 'flex' : 'none';
      });
      var p = document.getElementById('res-cmdb-sub');
      if (p) p.classList.toggle('open', _rcOpen);
    }
    /* 2026-09-17 修复「资源管理点不动 / 点了没反应」：
       旧实现是对称开关 `_rcOpen = !_rcOpen`。而 `_rcOpen` 在切到原生页时**不会被复位**
       （goRoute() 只清 _active，不动 _rcOpen）→ 于是「先点过资源管理（子菜单已展开）→ 切到
       告警日志 → 再点资源管理」时变成 true→false，只折叠子菜单而**完全不导航**，
       用户看到的就是"点了没反应/菜单卡死"。
       改为可预测语义：① 不在资源族页面时，点父级一律「展开子菜单 + 打开资源总览」；
       ② 已在资源族页面时，才只做子菜单开合（方便收起），不做页面切换。 */
    function toggleRc() {
      if (RC_PAGES[_active]) {          // 已在资源族注入页：仅开合子菜单
        _rcOpen = !_rcOpen;
        applyRcOpen();
        return;
      }
      if (!_rcOpen) { _rcOpen = true; applyRcOpen(); }  // 保证子项可见后再导航
      window.__RC_TAB__ = 'overview';
      switchTo('admin-options');
    }
    function ensureRcSubs() {
      var ref = document.getElementById('res-cmdb-sub');
      if (!ref) return;
      RC_SUBS.forEach(function(s) {
        var id = 'rc-sub-' + s.k;
        var ex = document.getElementById(id);
        if (ex) { ref = ex; return; }
        var a = document.createElement('a');
        a.className = 'nav-item rc-sub';
        a.id = id;
        a.href = 'javascript:void(0)';
        a.innerHTML = '<span class="nav-label">' + s.label + '</span>'; /* 数字角标已删（2026-09-04 需求） */
        if (s.perm) a.dataset.perm = s.perm;
        a.onclick = function(e) {
          e.preventDefault(); e.stopPropagation();
          if (s.route) { goRoute(s.route); return; }
          if (s.k === 'cabinets') { switchTo('cabinets'); return; }
          if (s.k === 'physical') { switchTo('physical'); return; }
          /* 2026-09-18：带 page 字段的子项 = 独立注入页（运维文件库）。
             必须显式 switchTo(s.page)，否则会落进下面 admin-options 的资源内 tab 分支，
             开出的会是资源总览页而非文件库。 */
          if (s.page) { switchTo(s.page); return; }
          if (_active === 'admin-options' && window.__RC_GOTO__) {
            window.__RC_GOTO__(s.k);
          } else {
            window.__RC_TAB__ = s.k;
            switchTo('admin-options');
          }
        };
        a.style.display = _rcOpen ? 'flex' : 'none';
        ref.insertAdjacentElement('afterend', a);
        ref = a;
      });
      applyRcOpen();
    }
    /* ══ 监控中心父级 + 设备管理子级（需求②） ══ */
    function applyMcOpen() {
      MC_SUBS.forEach(function (s) {
        var c = document.getElementById('mc-sub-' + s.k);
        if (c) c.style.display = _mcOpen ? 'flex' : 'none';
      });
      var p = document.getElementById('mc-parent');
      if (p) p.classList.toggle('open', _mcOpen);
    }
    function findRouteItem(route) {
      var nav = document.querySelector('.sidebar-nav');
      if (!nav) return null;
      var items = nav.querySelectorAll('.nav-item');
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (it.classList.contains('rc-sub') || it.classList.contains('mc-sub') || it.classList.contains('mc-parent') || it.classList.contains('res-sub')) continue;
        var r = it.getAttribute('data-route') || it.getAttribute('to') || it.getAttribute('href');
        if (r === route) return it;
      }
      return null;
    }
    // 监控中心子项点击后要有与其它菜单一致的蓝色强调：SPA 只把 active 加在它自己那个被隐藏的原始项上，
    // 我们可见的注入子项必须自己按当前路由补 active / router-link-exact-active。
    function mcActiveClasses(el, on) {
      if (!el) return;
      ['active', 'router-link-active', 'router-link-exact-active'].forEach(function (c) {
        if (el.classList.contains(c) !== on) el.classList.toggle(c, on); // 状态相同则不写，避免自触发 MutationObserver 死循环
      });
    }
    function syncMcActive() {
      var path = location.pathname || '/';
      /* 注入页打开时（_active 非空），路由型子项一律不点亮；
         但注入页本身若挂在「监控中心」下（目前只有「数据库」= db-monitor：
         MC_SUBS 里唯一带 page 字段的项），必须点亮它自己，
         否则点进数据库页后侧栏整列无高亮（2026-09-16 修复）。 */
      var pageKey = _active || '';
      var any = false;
      MC_SUBS.forEach(function (s) {
        // 「监控详情」子项已删（2026-09-16）：/monitor 列表页与 /monitor/<id> 设备详情页统一归属「设备管理」，
        // 详情是设备管理的下钻，这样从设备管理点「详情」进去后侧栏不会整列熄灭。
        var own = (s.k === 'dev') && /^\/monitor(\/|$)/.test(path);
        var on = pageKey ? (s.page === pageKey) : (s.route === path || own);
        if (on) any = true;
        mcActiveClasses(document.getElementById('mc-sub-' + s.k), on);
      });
      /* ⛔ 2026-11-16：「监控中心」是分组标题，不再跟随子项点亮
         （原 `mcActiveClasses(mc-parent, any)` 会让它带 active/router-link-active，
           被任何按 .nav-item.active 统计的代码当成导航项识别）。 */
      var _p = document.getElementById('mc-parent');
      if (_p && /(^|\s)(active|router-link-active|router-link-exact-active)(\s|$)/.test(_p.className)) {
        mcActiveClasses(_p, false);
      }
      if (any && !_mcOpen) { _mcOpen = true; applyMcOpen(); } // 直达/后退进来时自动展开，避免选中项不可见
      applyHl(); // 保留账号管理的手工高亮（Vue 重渲染/路由切换后重新贴回）
    }
    var _mcSyncT = 0;
    function scheduleMcActive() {
      if (_mcSyncT) return;
      _mcSyncT = setTimeout(function () { _mcSyncT = 0; syncMcActive(); }, 300);
    }
    window.addEventListener('popstate', function () { syncMcActive(); setTimeout(syncMcActive, 300); });
    document.addEventListener('click', scheduleMcActive, true);
    // 退出注入页模式并经隐藏的 SPA 原生 router-link 导航（无整页刷新）
    function goRoute(route) {
      /* 2026-09-17：作废任何「在途/待办」的注入页加载。
         否则「点注入页 → 紧接着点原生目录」时，那个注入页的 fetch 会在原生路由之后才落地，
         把页面内容/URL 覆盖回注入页（表现为 URL 与内容不一致、看着像卡住）。
         ⚠ 必须同时 endBusy()：过期回调走 `if (my !== _gen) return` 不会释放 _busy，
           而看门狗也因 `my !== _gen` 跳过 → 不同步释放就会把后续注入页点击**永久吞掉**。 */
      _gen++;
      _pending = null;
      endBusy();
      destroy(); _active = ''; markSub();
      var it = findRouteItem(route);
      if (it) {
        var prev = _routing; _routing = true;
        try { it.click(); } finally { _routing = prev; }
      }
      syncMcActive(); setTimeout(syncMcActive, 120); setTimeout(syncMcActive, 450);
    }
    function ensureMcSub() {
      var ref = document.getElementById('res-cmdb-sub') || devItem();
      if (!ref) return;
      var p = document.getElementById('mc-parent');
      if (!p) {
        p = document.createElement('a');
        p.className = 'nav-item mc-parent'; p.id = 'mc-parent';
        /* ⛔ 2026-11-16：不给 href、不绑 onclick —— 分组标题只有字（原来点击会折叠整组） */
        p.setAttribute('data-navhead', '1');
        p.setAttribute('role', 'presentation');
        p.innerHTML = '<span class="nav-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg></span><span class="nav-label">监控中心</span><span class="rc-arrow"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></span><span class="nav-active-bar"></span>';
        p.dataset.perm = 'machines';
        ref.insertAdjacentElement('beforebegin', p);
      }
      /* ⛔ 已存在时（Vue 自己渲染的那份带 href='javascript:void(0)'）也要摘掉链接语义，
         每次 ensure 都跑 ⇒ Vue 重渲染把它恢复回来也能自愈。 */
      if (p) {
        p.setAttribute('data-navhead', '1');
        if (p.hasAttribute('href')) p.removeAttribute('href');
      }
      /* ⭐ 2026-10-19：**父级已存在时也要逐个补齐子项**。
         旧实现是 `if (document.getElementById('mc-parent')) return;` —— Vue 重渲染很可能
         只删掉 .mc-sub 子项、却保留 #mc-parent，于是整段 return ⇒ 子项永远补不回来，
         表现为「监控中心」只剩一个空壳父级（用户：首次打开不显示，刷新一次才有）。
         资源管理那边（ensureRcSubs）本来就是逐个补齐，所以不会出这个问题。 */
      var anchor = p;
      MC_SUBS.forEach(function (s) {
        var id = 'mc-sub-' + s.k;
        var ex = document.getElementById(id);
        if (ex) { anchor = ex; return; }
        var c = document.createElement('a');
        c.className = 'nav-item mc-sub'; c.id = id; c.href = 'javascript:void(0)';
        c.innerHTML = '<span class="nav-label">' + s.label + '</span>';
        if (s.perm) c.dataset.perm = s.perm;
        c.onclick = function (e) { e.preventDefault(); e.stopPropagation(); if (s.page) { switchTo(s.page); } else { goRoute(s.route); } };
        c.style.display = _mcOpen ? 'flex' : 'none';
        anchor.insertAdjacentElement('afterend', c);
        anchor = c;
      });
      applyMcOpen();
    }
    // （原 hideMovedTopItems 已删除：顶级隐藏改由 CSS 属性选择器完成，Vue 重渲染也不会失效）

    // admin 页调用：高亮当前子项 / 更新数量角标
    /* ⚠ 防「过期注入页脚本覆盖高亮」（2026-09-17 修 _stress_pending T2/T3）：
       场景「账号管理(加载中) → 资源管理父级 → 硬件台账/账号管理」连点：
         · toggleRc() 把 admin-options 排入 _pending（其 HTML 被注入、内联脚本立即执行）；
         · 随后被 physical / admin-users 取代，最终页正确渲染；
         · 但 admin-options 的**异步 load()** 稍后才完成，其 go() 末尾调用 __RC_SET_ACTIVE__(k)
           → 用陈旧的 __RC_TAB__ 覆盖当前页的子项高亮（URL/内容都对，只有侧栏错）。
       这里以 **当前真正打开的注入页 `_active`** 做真源校验（不再用独立变量，避免 destroy 时序坑）：
         · `_active === 'admin-options'` 时，overview/resources/proj/owner 都是它的 tab → 受理；
         · 否则只受理与 `_active` 同名的键（physical/cabinets/resources…）；
         · `''` / '__none__'（明确熄灭）与 `_active` 为空时永远受理（不挡正常初始化）。 */
    window.__RC_SET_ACTIVE__ = function(k) {
      try {
        var isNone = (k === '' || k === '__none__');
        if (!isNone && _active) {
          var tabHost = (_active === 'admin-options' && ['overview', 'resources', 'proj', 'owner', 'pve'].indexOf(k) >= 0);
          if (!tabHost && _active !== k) return; // 过期页脚本：丢弃
        }
      } catch (e) {}
      document.querySelectorAll('.sidebar-nav .rc-sub').forEach(function(a) {
        a.classList.toggle('active', a.id === 'rc-sub-' + k);
      });
    };
    window.__RC_SET_COUNTS__ = function(counts) {
      counts = counts || {};
      RC_SUBS.forEach(function(s) {
        var a = document.getElementById('rc-sub-' + s.k);
        var c = a && a.querySelector('.rc-sub-cnt');
        if (!c) return;
        var n = counts[s.k];
        if (s.k === 'overview' || n === undefined || n === null) { c.textContent = ''; c.style.display = 'none'; return; }
        c.textContent = n;
        c.style.display = '';
      });
    };
    // 启动时拉 options/resources 填角标
    function refreshRcCounts() {
      var TOKEN = localStorage.getItem('token') || '';
      var hd = {'Content-Type':'application/json'};
      if (TOKEN) hd.Authorization = 'Bearer ' + TOKEN;
      Promise.all([
        fetch('/api/resource-cmdb/options', {headers:hd}).then(function(x){return x.json()}).catch(function(){return null}),
        fetch('/api/resource-cmdb/resources', {headers:hd}).then(function(x){return x.json()}).catch(function(){return []}),
        fetch('/api/machines/', {headers:hd}).then(function(x){return x.json()}).catch(function(){return []}),
        fetch('/api/resource-cmdb/cabinets', {headers:hd}).then(function(x){return x.json()}).catch(function(){return []})
      ]).then(function(rs) {
        var o = (rs[0] && rs[0].data) ? rs[0].data : {};
        var res = Array.isArray(rs[1]) ? rs[1] : ((rs[1] && rs[1].data) ? rs[1].data : []);
        var mach = Array.isArray(rs[2]) ? rs[2] : [];
        var cab = Array.isArray(rs[3]) ? rs[3] : ((rs[3] && rs[3].data) ? rs[3].data : []);
        var p = (o.bindings || {}).pve_location || [];
        var excl = o.machine_exclude || [];
        var imported = {};
        res.forEach(function(r){ if(r.machine_id!=null) imported[r.machine_id]=true; });
        var machN = 0;
        mach.forEach(function(mc){ if(excl.indexOf(mc.id)<0 && !imported[mc.id]) machN++; });
        var vmN = res.filter(function(r){ return r.category !== 'physical'; }).length;
        var phyN = res.filter(function(r){ return r.category === 'physical'; }).length;
        var rooms = {};
        cab.forEach(function(c){ if(c && c.room_name) rooms[c.room_name]=1; });
        var roomN = Object.keys(rooms).length;
        window.__RC_SET_COUNTS__({
          resources: vmN, /* 角标 = 资源台账真实行数（2026-09-04 口径核准；旧值 vmN+machN 混入未录入机器导致与页面 28 行对不上） */
          physical: phyN,
          cabinets: roomN,
          proj: (o.projects || []).length,
          owner: (o.owners || []).length,
          type: (o.machine_types || []).length
        });
      }).catch(function() {});
    }

    /* ═══════════════════════════════════════════════
       账号组件 / 权限门控 / 退出 / 修改密码
       ═════════════════════════════════════════════ */
    var _acctState = null;
    // 侧栏路由 → 权限 key 映射（管理员恒为全部）
    var ROUTE_PERM = {
      '/': 'dashboard', '/machines': 'machines', '/monitor': 'monitor',
      '/alerts': 'alerts', '/ai-analysis': 'ai', '/reports': 'reports',
      '/settings': 'settings', '/users': 'users', '/deploy-guide': 'deploy'
    };

    function esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }
    function authHeaders() {
      var t = localStorage.getItem('token') || '';
      var h = { 'Content-Type': 'application/json' };
      if (t) h.Authorization = 'Bearer ' + t;
      return h;
    }
    function fetchMe(cb) {
      fetch('/api/auth/me', { headers: authHeaders() })
        .then(function (x) { return x.ok ? x.json() : null; })
        .then(function (me) {
          if (me && me.username) {
            _acctState = { username: me.username, role: me.role, permissions: me.permissions || [] };
          }
          if (cb) cb(_acctState);
        })
        .catch(function () { if (cb) cb(_acctState); });
    }
    function applyPermGating() {
      if (!_acctState) return;
      var perms = _acctState.permissions || [];
      var isAdmin = _acctState.role === 'admin';
      document.querySelectorAll('.sidebar-nav .nav-item').forEach(function (it) {
        if (it.classList.contains('res-sub')) return; // 资源管理父级始终可见
        // 注入子项/父级（rc-sub / mc-parent / mc-sub）：按 data-perm 门控
        if (it.classList.contains('rc-sub') || it.classList.contains('mc-sub') || it.classList.contains('mc-parent')) {
          var pk = it.getAttribute('data-perm');
          if (!pk) { it.classList.remove('rc-no-perm'); return; }
          if (isAdmin || perms.indexOf(pk) >= 0) it.classList.remove('rc-no-perm');
          else it.classList.add('rc-no-perm');
          return;
        }
        var route = it.getAttribute('data-route') || it.getAttribute('to') || it.getAttribute('href');
        if (!route && it.querySelector('a')) route = it.querySelector('a').getAttribute('href') || it.querySelector('a').getAttribute('to');
        if (!route) return;
        var key = ROUTE_PERM[route];
        if (!key) return;
        if (isAdmin) { it.classList.remove('rc-no-perm'); return; }
        if (perms.indexOf(key) < 0) it.classList.add('rc-no-perm');
        else it.classList.remove('rc-no-perm');
      });
      // 资源管理父级：普通用户对 6 个子模块均无权限时，父级一并隐藏（2026-09-07 资源管理权限拆分）
      var anyRc = false;
      document.querySelectorAll('.sidebar-nav .rc-sub').forEach(function (a) {
        if (!a.classList.contains('rc-no-perm')) anyRc = true;
      });
      var rcParent = document.getElementById('res-cmdb-sub');
      if (rcParent && !isAdmin) rcParent.classList.toggle('rc-no-perm', !anyRc);
    }
    function ensureAcctWidget() {
      if (!_acctState) return;
      // 右上角账号下拉
      var right = document.querySelector('.topbar-right');
      if (right && !document.getElementById('rcAcct')) {
        var wrap = document.createElement('div');
        wrap.className = 'rc-acct';
        wrap.id = 'rcAcct';
        var nm = _acctState.display_name || _acctState.username;
        var initial = (nm || '?').slice(0, 1).toUpperCase();
        wrap.innerHTML =
          '<button class="rc-acct-btn" type="button"><span class="av">' + esc(initial) + '</span><span class="nm">' + esc(nm) + '</span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>' +
          '<div class="rc-acct-menu" id="rcAcctMenu" style="display:none">' +
          '<button data-act="pw"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="9" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>修改密码</button>' +
          '<div class="sep"></div>' +
          '<button data-act="logout"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>退出登录</button>' +
          '</div>';
        var timeEl = right.querySelector('.topbar-time');
        if (timeEl) right.insertBefore(wrap, timeEl); else right.appendChild(wrap);
        var btn = wrap.querySelector('.rc-acct-btn');
        var menu = wrap.querySelector('.rc-acct-menu');
        btn.addEventListener('click', function (e) { e.stopPropagation(); menu.style.display = menu.style.display === 'none' ? 'block' : 'none'; });
        menu.addEventListener('click', function (e) {
          var b = e.target.closest('button'); if (!b) return;
          var act = b.getAttribute('data-act');
          if (act === 'logout') { menu.style.display = 'none'; doLogout(); }
          else if (act === 'pw') { menu.style.display = 'none'; openChangePw(); }
        });
      }
      applyPermGating();
      ensureUserNav();
    }
    function userItem() {
      var items = document.querySelectorAll('.sidebar-nav .nav-item');
      for (var i = 0; i < items.length; i++) {
        if (/账号管理/.test(items[i].textContent || '') && getComputedStyle(items[i]).display !== 'none') return items[i];
      }
      return null;
    }
    function ensureUserNav() {
      var items = document.querySelectorAll('.sidebar-nav .nav-item');
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        if (/账号管理/.test(it.textContent || '')) {
          if (it.dataset.rcUserBound) return;
          it.dataset.rcUserBound = '1';
          it.addEventListener('click', function (e) {
            if (!_acctState || _acctState.role !== 'admin') return; // 非 admin：放行给原生路由
            e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
            openUserMgmt();
          }, true);
          return;
        }
      }
    }
    /* 目录点击统一入口（capture，早于元素上的监听）：
       - 点「账号管理」：admin 走注入页（阻止原生跳转）并手工高亮；非 admin **放行**给 SPA 原生 /users
       - 点其它目录项：摘掉账号管理的手工高亮，避免双高亮
       ⚠ 时序坑（2026-09-09）：/api/auth/me 可能还没回来（_acctState 为 null），
         早期写法此时直接放行 → 被 Vue router-link 抢走而跳到原生 /users。
         改为**无论如何先拦下**，未就绪就补拉一次 /me 再决定，行为完全确定。
       ⚠ 自触发坑（2026-09-09）：goRoute() 内部用 it.click() 驱动原生路由，
         那个 click 会被本 handler 再次拦下形成自调用 → 用 _routing 放行。 */
    document.addEventListener('click', function (e) {
      var a = (e.target && e.target.closest) ? e.target.closest('.nav-item') : null;
      if (!a) return;
      if (_routing) return; // 我们自己发出的路由点击：原样放行给 Vue router-link
      if (/账号管理/.test(a.textContent || '')) {
        if (_acctState && _acctState.role !== 'admin') { setHl(null); return; } // 非 admin：交给原生路由
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        if (_acctState) {
          openUserMgmt(); // 角色已确认为 admin
        } else {
          fetchMe(function (st) {
            if (st && st.role === 'admin') openUserMgmt(); else goRoute('/users');
          });
        }
        return;
      }
      if (a !== _hlEl) setHl(null);
    }, true);
    function doLogout() {
      localStorage.removeItem('token');
      localStorage.removeItem('userInfo');
      try { localStorage.removeItem('user'); } catch (e) {}
      location.reload();
    }
    function openUserMgmt() {
      /* ⚠ 已在账号管理页时**不能直接 return**（2026-09-17 修 _stress_pending T3）：
         场景「账号管理 → 资源管理父级 → 账号管理」三连点：
           · 第 2 次点击(toggleRc/markSub)会 clearNavActive() + setHl(null)，把账号管理的手工高亮摘掉；
           · 第 3 次点击若因 _active 仍为 'admin-users' 而提前 return，高亮就**永久丢失**（侧栏整列无高亮）。
         这里改为：重复进入同一页时至少把手工高亮重新贴回（幂等，无副作用）。 */
      if (_active === 'admin-users') { setHl(userItem()); return; }
      window.__RC_TAB__ = 'users';
      switchTo('admin-users');
      setHl(userItem()); // 注入页不带原生路由，手工给「账号管理」加高亮
    }
    function openChangePw() {
      var st = document.getElementById('rcpw-style');
      if (!st) {
        st = document.createElement('style'); st.id = 'rcpw-style';
        st.textContent = '.rcpw-layer{position:fixed;inset:0;z-index:7000;display:flex;align-items:center;justify-content:center;background:rgba(15,23,42,.45)}' +
          '.rcpw-box{width:340px;background:#fff;border-radius:14px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,.3)}' +
          '.rcpw-title{font-size:16px;font-weight:600;margin-bottom:14px;color:#1f2937}' +
          '.rcpw-box label{display:block;font-size:12px;color:#6b7280;margin:10px 0 4px}' +
          '.rcpw-box input{width:100%;height:36px;border:1px solid #d1d5db;border-radius:8px;padding:0 10px;font-size:13px;box-sizing:border-box}' +
          '.rcpw-box input:focus{outline:none;border-color:#1B3F7A}' +
          '.rcpw-err{color:#dc2626;font-size:12px;min-height:16px;margin-top:8px}' +
          '.rcpw-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:16px}' +
          '.rcpw-cancel,.rcpw-ok{height:34px;padding:0 16px;border-radius:8px;font-size:13px;cursor:pointer;border:1px solid #d1d5db;background:#fff;color:#374151}' +
          '.rcpw-ok{background:#1B3F7A;border-color:#1B3F7A;color:#fff}.rcpw-ok:hover{background:#16335f}';
        document.head.appendChild(st);
      }
      var layer = document.getElementById('rcPwLayer');
      if (!layer) {
        layer = document.createElement('div'); layer.id = 'rcPwLayer'; layer.className = 'rcpw-layer';
        layer.innerHTML = '<div class="rcpw-box">' +
          '<div class="rcpw-title">修改密码</div>' +
          '<label>原密码</label><input id="rcpwOld" type="password" autocomplete="off"/>' +
          '<label>新密码</label><input id="rcpwNew" type="password" autocomplete="off"/>' +
          '<label>确认新密码</label><input id="rcpwNew2" type="password" autocomplete="off"/>' +
          '<div class="rcpw-err" id="rcpwErr"></div>' +
          '<div class="rcpw-actions"><button class="rcpw-cancel" id="rcpwCancel">取消</button><button class="rcpw-ok" id="rcpwOk">确定</button></div>' +
          '</div>';
        document.body.appendChild(layer);
        layer.addEventListener('click', function (e) { if (e.target === layer) closeChangePw(); });
        layer.querySelector('#rcpwCancel').addEventListener('click', closeChangePw);
        layer.querySelector('#rcpwOk').addEventListener('click', function () {
          var old = layer.querySelector('#rcpwOld').value;
          var nv = layer.querySelector('#rcpwNew').value;
          var nv2 = layer.querySelector('#rcpwNew2').value;
          var err = layer.querySelector('#rcpwErr');
          err.textContent = '';
          if (nv.length < 6) { err.textContent = '新密码至少 6 位'; return; }
          if (nv !== nv2) { err.textContent = '两次输入的新密码不一致'; return; }
          fetch('/api/auth/change-password', {
            method: 'PUT', headers: authHeaders(),
            body: JSON.stringify({ old_password: old, new_password: nv })
          }).then(function (x) {
            return x.json().then(function (d) { return { ok: x.ok, d: d }; });
          }).then(function (r) {
            if (r.ok) { closeChangePw(); alert('密码修改成功，请重新登录'); doLogout(); }
            else { err.textContent = (r.d && r.d.detail) || '修改失败'; }
          }).catch(function () { err.textContent = '网络错误'; });
        });
      }
      layer.style.display = 'flex';
    }
    function closeChangePw() { var l = document.getElementById('rcPwLayer'); if (l) l.style.display = 'none'; }
    document.addEventListener('click', function (e) {
      var m = document.getElementById('rcAcctMenu');
      if (m && m.style.display !== 'none' && !(e.target.closest && e.target.closest('#rcAcct'))) m.style.display = 'none';
    });

    function getMain() { return document.querySelector('.main-area'); }

    /* 判断当前注入页是否**真的渲染出来了**（而不是只剩 _active 标记、DOM 已空）。
       用于把「同页再点」区分成两种意图：
         · 页面健在  → 视为重复导航，**幂等地重新断言**（而不是关掉它！）
         · 页面已空/异常 → 视为需要重新加载，走 enter() 自愈 */
    function isRendered(page) {
      try {
        var root = document.getElementById(ROOT_ID);
        if (!root) return false;
        if (root.style.display === 'none') return false;
        if (root.innerHTML.length < 200) return false; // 仅剩 style 骨架 = 没内容
        return true;
      } catch (e) { return false; }
    }
    function switchTo(page) {
      if (_busy) { _pending = page; return; }
      /* ⚠ 2026-09-20 修复「左侧目录切换过快/重复点同一目录 → 页面消失、点了没反应」：
         旧写法对 `_active === page` 一律 **toggle 关闭**（destroy + _active='' + URL 回 '/'）。
         后果：用户快速连点目录时，只要点到「当前已打开的那一页」，该页就被关掉、
         侧栏高亮熄灭、URL 变 '/'，看起来就是"卡死/点了没反应"——而且**不发任何 fetch**，
         所以从网络层完全看不出问题（实测：连点 8 轮后点 filelib，fetch=[]、rootLen=0）。
         正确语义：目录点击 = **导航**，永远不该把用户想看的页关掉。
         故改为：页面健在 → 幂等重断言（保持 _active / URL / 主区可见 / 高亮）；
                 页面已空 → 走 enter() 重新加载（自愈）。
         显式关闭注入页仍由原生目录项（goRoute）或侧栏点击 capture 处理器负责。 */
      if (_active === page) {
        if (isRendered(page)) {
          // 幂等重断言：确保主区显示的是本页、URL 是 /u/<page>、高亮在本项
          try {
            var m0 = getMain();
            if (m0) Array.from(m0.children).forEach(function (c) {
              if (c.id !== ROOT_ID && !c.classList.contains('topbar')) c.style.display = 'none';
            });
            var r0 = document.getElementById(ROOT_ID);
            if (r0) r0.style.display = '';
            document.body.classList.add('has-res-root');
          } catch (e) {}
          markSub();
          return;
        }
        // 标记还在但 DOM 已空（被过期回调 destroy 掉）：重新加载，别让用户面对空白
        _active = '';
      }
      destroy();
      _active = page; markSub();
      document.body.classList.toggle('has-res-root', _active !== '');
      enter(page);
    }

    function enter(page) {
      var url = '/' + page + '.html';
      var m = getMain();
      if (!m) return;
      var my = ++_gen; // 本次加载代号（过期回调凭它丢弃）
      _busy = true;
      if (_busyT) { clearTimeout(_busyT); _busyT = 0; }
      /* 看门狗：超时未完成就 abort + 复原主区 + 补做最后一次点击意图，
         绝不让 _busy 永远挂住（否则整页菜单都点不动）。 */
      _busyT = setTimeout(function () {
        _busyT = 0;
        if (!_busy || my !== _gen) return;
        try { if (_abort) _abort.abort(); } catch (e) {}
        _busy = false; _abort = null;
        destroy();
        flushPending();
      }, ENTER_TIMEOUT);
      _saved = Array.from(m.children).filter(function(c) {
        return c.id !== ROOT_ID && !c.classList.contains('topbar');
      });
      _saved.forEach(function(c) { c.style.display = 'none'; });
      var root = document.getElementById(ROOT_ID);
      if (!root) { root = document.createElement('div'); root.id = ROOT_ID; m.appendChild(root); }
      root.style.display = '';
      try { if (_abort) _abort.abort(); } catch (e) {} // 取消上一次仍挂着的注入页拉取
      var _ac = null;
      try { _ac = (typeof AbortController !== 'undefined') ? new AbortController() : null; } catch (e) {}
      _abort = _ac;
      fetch(url, { cache: 'no-store', signal: _ac ? _ac.signal : undefined })
        .then(function(r) { return r.text(); })
        .then(function(text) {
          if (my !== _gen) return; // 过期回调：期间已有更新的导航，丢弃，别覆盖当前页
          /* 防竞态：本页仍是当前注入页时，把主区状态重新断言回来。
             （否则若 80ms 延迟 destroy() 或原生路由回调抢先执行，会把 root 隐藏、
               _saved 恢复显示，导致内容渲染进"看不见的 root" → 页面空白/点了没反应） */
          if (_active === page) {
            try {
              var m2 = getMain();
              if (m2) Array.from(m2.children).forEach(function (c) {
                if (c.id !== ROOT_ID && !c.classList.contains('topbar')) c.style.display = 'none';
              });
              root.style.display = '';
              document.body.classList.add('has-res-root');
            } catch (e) {}
            syncUrl(); // 再断言一次 /u/<page>，避免被原生路由的 pushState 覆盖
          }
          window.__RES_INLINE__ = true;
          var doc = new DOMParser().parseFromString(text, 'text/html');
          var css = '';
          doc.querySelectorAll('style').forEach(function(s) {
            var t = s.textContent; t = t.replace(/:root(\.[\w-]+)?\s*\{[^}]*\}/g, ''); css += t + '\n';
          });
          root.innerHTML =
            '<style id="res-inline-style">@scope(#res-main-root){' + css + '}</style>' + doc.body.innerHTML;
          /* 注入页的内联脚本会在 document 上挂 click/keydown/drag 等监听器。
             ⚠ 2026-09-09：这些监听器在切页时从未被摘除 —— 既会泄漏累积（重复触发），
             也会因为引用了已被清空的节点而在后续任何点击时抛 TypeError
             （观测到 "Cannot read properties of null (reading 'style')"）。
             做法：执行注入脚本期间代理 addEventListener 记账，destroy 时统一摘除。 */
          releaseInjectedListeners(); // 兜底：直接进入 enter() 而未走 destroy() 的情况
          /* ⚠ 2026-09-20：注入页的**迟到异步回调**会在 destroy() 之后写已消失的 DOM，
             抛出「Cannot set properties of null (setting 'innerHTML')」等错误。
             这类错误纯属控制台噪声（实测所有导航/菜单/点击均正常），但会随连点次数**累积**
             （连续 8 轮 × 12 跳：物理台账/数据库页各贡献若干条），淹没真实故障。
             已逐页加空值守卫（admin-options/filelib/physical/db-monitor），此处再兜一层：
             用一次性全局兜底吞掉「本世代已结束」后发生的这一类 null 写错误。
             ⚠ 只吞 DOM null 写/读这一族，其它错误（语法/网络/逻辑）照常抛出，绝不掩盖真问题。 */
          installPageGuard();
          var _origAdd = document.addEventListener;
          document.addEventListener = function (t, h, o) {
            _injLs.push([t, h, o]);
            return _origAdd.call(document, t, h, o);
          };
          try {
            doc.querySelectorAll('script').forEach(function(sc) {
              var ns = document.createElement('script'); ns.textContent = sc.textContent; root.appendChild(ns);
            });
          } finally {
            document.addEventListener = _origAdd;
          }
          var fix = document.createElement('style'); fix.id = 'res-fix-style';
          fix.textContent = '@scope(#res-main-root){.sidebar,.toasts,#toasts,[class*="fixed"]{display:none!important}}';
          root.appendChild(fix);
          try { if (page === 'cabinets' && window.__RC_SET_ACTIVE__) window.__RC_SET_ACTIVE__('cabinets'); } catch(e) {}
          try { if (page === 'physical' && window.__RC_SET_ACTIVE__) window.__RC_SET_ACTIVE__('physical'); } catch(e) {}
          /* 通用兜底：任何直接对应 rc-sub 的注入页，进入后都以其自身 k 点亮子项，
             不依赖各页内联脚本是否调用了 __RC_SET_ACTIVE__（也修正 __RC_TAB__ 陈旧的情况）。 */
          try {
            if (window.__RC_SET_ACTIVE__ && RC_SUBS.some(function (x) { return x.k === page; })) {
              window.__RC_SET_ACTIVE__(page);
            }
          } catch(e) {}
          try { if (page === 'db-monitor') { var dbs = document.getElementById('mc-sub-db'); if (dbs) dbs.classList.add('active'); } } catch(e) {}
          if (page === 'admin-users') afterBusySyncUser();
          endBusy();
          flushPending();
        }).catch(function() {
          if (my !== _gen) return; // 旧请求被 abort / 已被新导航取代：不要拆掉当前页
          destroy(); endBusy(); flushPending();
        });
    }

    function destroy() {
      releaseInjectedListeners();
      _injGen++; // 让所有「本世代」注入页的迟到回调凭代号自弃（见 installPageGuard）
      var root = document.getElementById(ROOT_ID);
      if (root) { root.style.display = 'none'; root.innerHTML = ''; }
      if (_saved) { _saved.forEach(function(c) { c.style.display = ''; }); _saved = null; }
      /* ⚠ 2026-09-20 改为**注册表驱动**（原为 8 个硬编码钩子）。
         根因：清单漏登了 `__filelibDestroy` / `__dbDestroy` → 这两个页每次离开都不清理，
         其 setInterval + document 监听器永久存活 → 反复切换时泄漏累积：
         实测连续 8 轮 × 12 跳后 pageerrors 单调增长 4→24（`setting 'innerHTML'` ×11、
         `reading 'projects'/'owners'/'appendChild'`），既拖慢每次点击也让页面行为变怪。
         注入页只需 `window.__REG_DESTROY__(fn)` 登记，即可保证被清理，不会再漏。 */
      if (_destroyHooks.length) {
        var hs = _destroyHooks; _destroyHooks = [];
        hs.forEach(function (fn) { try { fn(); } catch (e) {} });
      }
      try {
        var hookMap = {
          'res': '__resDestroy', 'cab': '__cabDestroy', 'phy': '__phyDestroy',
          'db': '__dbDestroy', 'filelib': '__filelibDestroy',
          'sla': '__SLADestroy', 'tp': '__TPDestroy', 'cap': '__CAPDestroy', 'maint': '__MAINTDestroy'
        };
        Object.keys(hookMap).forEach(function (k) {
          var n = hookMap[k];
          try { if (typeof window[n] === 'function') window[n](); } catch (e) {}
        });
      } catch (e) {}
      try { delete window.__RES_INLINE__; } catch(e) {}
      try { delete window.__CAB_INLINE__; } catch(e) {}
      var st = document.getElementById('res-inline-style'); if (st) st.remove();
      var fx = document.getElementById('res-fix-style'); if (fx) fx.remove();
      try { if (window.__RC_SET_ACTIVE__) window.__RC_SET_ACTIVE__(''); } catch(e) {}
      try { var dbs = document.getElementById('mc-sub-db'); if (dbs) dbs.classList.remove('active'); } catch(e) {}
      markSub();
      document.body.classList.remove('has-res-root');
      /* 开启「迟到回调」抑制窗口：销毁后的 1.5s 内，注入页遗留的异步回调
         若写已消失的 DOM，其 null 访问错误在此被吞掉（详见 installPageGuard）。 */
      _pgWindowUntil = (typeof performance !== 'undefined' && performance.now)
        ? performance.now() + 1500 : 0;
      _injGen++;
    }

    /* ── 注入页「迟到回调」兜底 ──────────────────────────────────────────
       问题：注入页内联脚本常 `var m = document.getElementById('x')`，稍后在 fetch/.then
             回调里 `m.innerHTML = ...`。若期间页面被 destroy()，m 已随 root 一起被清除
             → 抛 TypeError（在 null 上写属性）。
       实测：连续 8 轮 × 12 跳后这类错误由 4 条累积到 29 条（`setting 'innerHTML'` ×13、
             `reading 'projects'/'owners'` ×9 …），淹没真实故障、也让抓日志变难。
       处置：① 逐页加空值/就绪守卫（admin-options / filelib / physical / db-monitor 已做）；
             ② 此处再兜一层：仅在「destroy() 之后的 1.5s 窗口」内，且**严格匹配**
                「在 null 上访问 DOM 属性」这一族消息时，阻止其冒泡到 pageerror。
             ⚠ 绝不吞其它错误；窗口外/不匹配时一律放行，避免掩盖真问题。 */
    var _pgWindowUntil = 0, _pgInstalled = false, _pgSuppressed = 0;
    function installPageGuard() {
      if (_pgInstalled) return;
      _pgInstalled = true;
      window.addEventListener('error', function (ev) {
        try {
          if (!_pgWindowUntil || performance.now() > _pgWindowUntil) return;
          var m = (ev && ev.message) || '';
          var hit = /Cannot (?:set|read) propert(?:y|ies) of null/.test(m) &&
                    /(?:innerHTML|appendChild|style|textContent|projects|owners|classList|dataset|value|children)/.test(m);
          if (hit) { ev.preventDefault(); ev.stopImmediatePropagation(); _pgSuppressed++; }
        } catch (e) {}
      }, true);
    }
    window.__PG_STAT__ = function () { return { suppressed: _pgSuppressed, windowUntil: _pgWindowUntil }; };

    // 全局 API：让注入页面（如 admin-options.html）切到 SPA 路由（监控中心设备页等，无整页刷新）
    window.__GO_ROUTE__ = function(route) { goRoute(route); };
    /* 全局 API：注入页登记自己的清理函数（setInterval / 全局监听 / 图表实例 …）。
       在任何时刻登记都有效；destroy() 会调用并清空。 */
    window.__REG_DESTROY__ = function(fn) {
      if (typeof fn === 'function') _destroyHooks.push(fn);
    };
    // 全局 API：让注入页面（如 admin-options.html）切换到其它页
    window.__INJECT_TO__ = function(page) {
      if (page === 'resources') {
        // 切到 resources 页同时保留 admin 页（让"打开资源台账"按钮工作）
        enter('resources');
        _active = 'resources'; markSub();
      } else if (page === 'cabinets' || page === 'physical') {
        // 来自物理机管理"定位到机柜"等联动跳转
        switchTo(page);
      }
    };

    document.addEventListener('click', function(e) {
      if (!_active) return;
      var a = (e.target && e.target.closest) ? e.target.closest('.nav-item') : null;
      if (!a || a.classList.contains('res-sub') || a.classList.contains('rc-sub') || a.classList.contains('mc-parent')) return;
      var g = _gen; // 记下加载代号：80ms 内若有新的注入页接管，就不许再拆掉它
      _active = ''; markSub();
      _rcOpen = false; applyRcOpen();
      setTimeout(function() { if (_gen !== g) return; destroy(); }, 80);
    });

    function watchMain() {
      if (_obs) { try { _obs.disconnect(); } catch(e) {} }
      var m = getMain();
      if (!m) return;
      _obs = new MutationObserver(function() {
        if (_mainT) return;
        _mainT = setTimeout(function() {
          _mainT = 0;
          if (_active && !document.getElementById(ROOT_ID))
            setTimeout(function() { if (_active) enter(_active); }, 200);
        }, 60);
      });
      _obs.observe(m, { childList: true });
    }
    // 性能：60ms 防抖，只监听直接子节点变化（不监听 subtree，避免 hover/动画/状态变化频繁触发）
    var _mainT = 0, _sideT = 0;
    /* 幂等的侧栏注入链（renameDevItem 会 return 短路，但注入节点需各自判存在） */
    function injectSide() {
      renameDevItem(); ensureMcSub(); ensureSub(); ensureRcSubs(); syncMcActive();
      if (_acctState) ensureAcctWidget();
      maybeDeepLink();
    }
    /* ⚠ 自愈（2026-09-17 修「侧栏偶发只剩 9 项、资源管理整族消失」）：
       boot() 早期 document.querySelector('.sidebar-nav') 可能命中一个**随后被 Vue 丢弃的中间态 nav**：
       此时我们把 mc-parent / 所有 mc-sub-* / res-cmdb-sub / rc-sub-* 全插进去了，但 Vue 重渲染把整棵子树换掉
       → 注入节点全灭，而 _obsSide 观察的是**已脱离文档的旧 nav**，childList 再也不触发
       → 侧栏永久停在原生 9 项（资源管理/数据库/SLA 等全无）。
       下面这个 1s 巡检做两件事：① nav 节点身份变了就重挂观察器；② 关键锚点缺失就重跑注入链。
       代价极低（仅 3 次 getElementById），且天然覆盖 Vue 任意次重渲染。 */
    var _sideNavRef = null;
    function sideIntegrity() {
      /* 只查 2 个锚点不够：Vue 重渲染可能只删掉「子项」而留下父级，
         导致「监控中心 / 资源管理」展开后是空壳（用户看到"没展示出来"）。
         这里同时校验锚点 + 子项数量，任一不足即视为被抹，立刻补回。 */
      if (!document.getElementById('mc-parent')) return false;
      if (!document.getElementById('res-cmdb-sub')) return false;
      if (document.querySelectorAll('.sidebar-nav .mc-sub').length < MC_SUBS.length) return false;
      if (document.querySelectorAll('.sidebar-nav .rc-sub').length < RC_SUBS.length) return false;
      return true;
    }
    function maintainSide() {
      var nav = document.querySelector('.sidebar-nav');
      if (!nav) return;
      if (nav !== _sideNavRef) { _sideNavRef = nav; watchSide(); }
      // 完整性不足 ⇒ Vue 抹掉了注入 ⇒ 立刻补回（injectSide 幂等）
      if (!sideIntegrity()) injectSide();
    }
    function watchSide() {
      if (_obsSide) { try { _obsSide.disconnect(); } catch(e) {} }
      var nav = document.querySelector('.sidebar-nav');
      if (!nav) return;
      _obsSide = new MutationObserver(function() {
        if (_sideT) return;
        _sideT = setTimeout(function() {
          _sideT = 0;
          injectSide();
        }, 60);
      });
      _obsSide.observe(nav, { childList: true });
    }

    var _t = 0;
    (function boot() {
      if (document.querySelector('.sidebar-nav')) {
        injectSide(); watchMain(); watchSide(); refreshRcCounts();
        fetchMe(function (st) { ensureAcctWidget(); maybeDeepLink(); });
        syncMcActive(); setTimeout(syncMcActive, 600);
        // 自愈巡检：600ms 间隔（原 1s），仅在完整性不足时真干活；首发加载被 Vue 抹掉后 ~1s 内补回
        setInterval(maintainSide, 600);
      }
      else if (_t++ < 300) setTimeout(boot, 250);
    })();
  })();
/* ══ MC-MACH-STATS 设备管理三卡 ══ */
/* ===MC-MACH-STATS 2026-09-07 设备管理三卡===
/* 设备管理 /machines 顶部三张小卡片
 * - 复用已注入的 .stat-grid/.stat-card（mc CSS 已统一风格），零新增 CSS
 * - 口径＝当前列表（与页面表格/"N 台设备" 自洽），随展开/筛选/搜索实时更新
 * - 数字 count-up 650ms；prefers-reduced-motion 下直接赋值
 */
(function () {
  'use strict';
  var ID = 'mc-mach-stats';
  var ICONS = {
    total: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="7" rx="2"></rect><rect x="2" y="13" width="20" height="7" rx="2"></rect><line x1="6" y1="7.5" x2="6.01" y2="7.5"></line><line x1="6" y1="16.5" x2="6.01" y2="16.5"></line></svg>',
    online: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M8.5 12.5l2.5 2.5 4.5-5"></path></svg>',
    offline: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M9.5 9.5l5 5"></path><path d="M14.5 9.5l-5 5"></path></svg>'
  };

  function reduced() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion:reduce)').matches);
  }

  function counts() {
    var mp = document.querySelector('.main-area .machines-page');
    if (!mp) return null;
    var rows = Array.prototype.slice.call(mp.querySelectorAll('.table-wrap tbody tr'));
    var on = 0, off = 0;
    rows.forEach(function (tr) {
      var st = tr.querySelector('.col-status, .status-pill, .status-badge');
      var t = st ? (st.textContent || '').trim() : (tr.textContent || '');
      if (t.indexOf('在线') >= 0) on++;
      else if (t.indexOf('离线') >= 0) off++;
    });
    return { total: rows.length, on: on, off: off };
  }

  function pct(n, total) { return total ? Math.round((n / total) * 100) : 0; }
  /* 同值不写：避免 textContent 赋值自激 MutationObserver 循环（见 countUp 注释） */
  function setTxt(el, s) { if (el && el.textContent !== s) el.textContent = s; }

  function card(label, ico) {
    var el = document.createElement('article');
    el.className = 'stat-card mc-anim';
    el.innerHTML =
      '<div class="stat-top"><span class="stat-icon">' + ico + '</span></div>' +
      '<p class="stat-value">0</p>' +
      '<p class="stat-label">' + label + '</p>' +
      '<p class="stat-sub"></p>';
    return el;
  }

  function countUp(el, to) {
    /* ⚠ 值未变则不写 DOM（2026-09-17）：给 textContent 赋**同值**也会产生 mutation，
        会自触发 200ms 防抖 → schedule() → run() → update() → 再赋值 → **永久 5Hz 自激循环**，
        页面永远不"静默"（实测 /machines、/alerts 静默等待 8s 必然超时、每秒 5 次突变批次）。 */
    if (el.textContent === String(to)) return;
    var from = parseInt(String(el.textContent || '0').replace(/[^\d-]/g, ''), 10);
    if (isNaN(from)) from = 0;
    if (reduced() || from === to) { el.textContent = String(to); return; }
    var dur = 650, t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    function step(t) {
      var p = Math.min(1, (t - t0) / dur);
      var e = 1 - Math.pow(1 - p, 3);
      el.textContent = String(Math.round(from + (to - from) * e));
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  function update(g) {
    var c = counts();
    if (!c) return;
    var vs = g.querySelectorAll('.stat-value');
    var ss = g.querySelectorAll('.stat-sub');
    if (vs.length < 3) return;
    countUp(vs[0], c.total);
    countUp(vs[1], c.on);
    countUp(vs[2], c.off);
    setTxt(ss[0], '当前列表');
    setTxt(ss[1], '占比 ' + pct(c.on, c.total) + '%');
    setTxt(ss[2], '占比 ' + pct(c.off, c.total) + '%');
  }

  function build() {
    var g = document.createElement('div');
    g.className = 'stat-grid';
    g.id = ID;
    g.appendChild(card('设备总数', ICONS.total));
    g.appendChild(card('在线', ICONS.online));
    g.appendChild(card('离线', ICONS.offline));
    return g;
  }

  // 立即补齐（Vue 重渲染抹掉时即时补回，避免闪烁）
  function sync() {
    if (location.pathname.replace(/\/$/, '') !== '/machines') {
      var old = document.getElementById(ID);
      if (old && old.parentNode) old.parentNode.removeChild(old);
      return false;
    }
    var mp = document.querySelector('.main-area .machines-page');
    if (!mp) return false;
    var g = document.getElementById(ID);
    if (!g) {
      var anchor = mp.querySelector('.page-header') || mp.firstElementChild;
      g = build();
      if (anchor && anchor.parentNode === mp) anchor.insertAdjacentElement('afterend', g);
      else mp.insertBefore(g, mp.firstChild);
    }
    return true;
  }

  var timer = null, confirm = null;
  function run() {
    try { var g = document.getElementById(ID); if (g) update(g); } catch (e) {}
    // DOM 常分批渲染：更新后 800ms 再确认一次，避免停在未稳定的中间态
    if (confirm) clearTimeout(confirm);
    confirm = setTimeout(function () {
      confirm = null;
      try { var g = document.getElementById(ID); if (g) update(g); } catch (e) {}
    }, 800);
  }

  function schedule() {
    sync();
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; run(); }, 200);
  }

  function boot() {
    try {
      schedule();
      var mo = new MutationObserver(schedule);
      // characterData：状态文字(在线/离线)变化也要触发重算
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('popstate', schedule);
  var ps = history.pushState;
  if (ps) {
    history.pushState = function () { var r = ps.apply(this, arguments); setTimeout(schedule, 60); return r; };
  }
})();

/* ══ MC-MACH-VIEW 设备管理「列表 / 卡片」视图切换 ══ */
/* ===MC-MACH-VIEW 2026-09-16===
 * 需求：设备管理 /machines 加一个切换按钮，把表格列表变成「监控详情 /monitor」那种卡片。
 * - 数据源＝当前表格行（跟随筛选/搜索，与 MC-MACH-STATS 三卡同口径）
 * - 卡片外观复用 .machine-mini-card（mc-custom.css L133 既有规则），本模块只补内部布局
 * - 卡片点击 → 代理该行原生「详情」按钮（复用原生 /monitor/<id> 跳转，零 id 依赖）
 *     hover 浮出的铅笔 → 代理「编辑」按钮
 * - 进度条配色对齐监控详情：<60 绿 #52c41a / 60~80 橙 #faad14 / >=80 红 #ff4d4f
 * - 视图模式记 localStorage('mcMachView')，默认 list；切换控件挂在 .page-header 右侧（绝对定位，不动原生流）
 */
(function () {
  'use strict';
  var ID = 'mc-mach-view';
  var GRID_ID = 'mc-mach-cards';
  var GROUP_ID = 'mc-mach-groups';
  var LS_KEY = 'mcMachView';
  var C_OK = '#52c41a', C_WARN = '#faad14', C_BAD = '#ff4d4f';

  var ICON_LIST = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line></svg>';
  var ICON_CARDS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"></rect><rect x="14" y="3" width="7" height="7" rx="1.5"></rect><rect x="3" y="14" width="7" height="7" rx="1.5"></rect><rect x="14" y="14" width="7" height="7" rx="1.5"></rect></svg>';
  /* 2026-09-17 新增「按分组」视图：数据源 /api/advanced/group-stats（后端早已就绪、此前无入口） */
  var ICON_GROUPS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h18"></path><path d="M3 12h18"></path><path d="M3 17h18"></path><circle cx="6.5" cy="7" r="1.6"></circle><circle cx="6.5" cy="12" r="1.6"></circle><circle cx="6.5" cy="17" r="1.6"></circle></svg>';
  var ICON_EDIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>';

  function getView() {
    try {
      var v = localStorage.getItem(LS_KEY);
      return (v === 'cards' || v === 'groups') ? v : 'list';
    } catch (e) { return 'list'; }
  }
  function setView(v) { try { localStorage.setItem(LS_KEY, v); } catch (e) {} }
  function page() { return document.querySelector('.main-area .machines-page'); }

  function num(s) { var m = String(s == null ? '' : s).match(/-?\d+(\.\d+)?/); return m ? parseFloat(m[0]) : NaN; }
  function barColor(v) { if (!isFinite(v)) return C_OK; if (v >= 80) return C_BAD; if (v >= 60) return C_WARN; return C_OK; }

  // 需要渲染的行：必须带名称列（排除子机展开行/空态行）
  function rows() {
    var mp = page(); if (!mp) return [];
    return Array.prototype.slice.call(mp.querySelectorAll('.table-wrap tbody tr')).filter(function (tr) {
      return !!tr.querySelector('.col-name');
    });
  }

  function rowData(tr) {
    var txt = function (sel) { var e = tr.querySelector(sel); return e ? (e.textContent || '').trim() : ''; };
    var ms = Array.prototype.slice.call(tr.querySelectorAll('.col-metric')).slice(0, 3).map(function (td) {
      return (td.textContent || '').trim();
    });
    // 名称：优先取名称链接文本（表格里子机带折叠树前缀 ├ └ │，卡片需还原为纯名，与监控详情一致）
    var linkEl = tr.querySelector('.col-name a, .col-name .row-link');
    var name = linkEl ? (linkEl.textContent || '').trim() : txt('.col-name');
    name = name.replace(/^[\s\u2500-\u257F|]+/, '');
    return {
      name: name || '未命名',
      ip: txt('.col-ip'),
      type: txt('.col-type'),
      online: txt('.col-status').indexOf('在线') >= 0,
      cpu: ms[0] || '—', mem: ms[1] || '—', disk: ms[2] || '—',
      tr: tr
    };
  }

  // 代理原生行操作按钮（详情 / 编辑 / AI），完全复用原生跳转逻辑
  function proxyAction(tr, label) {
    try {
      var btns = tr.querySelectorAll('.col-actions button, .col-actions a');
      for (var i = 0; i < btns.length; i++) {
        if ((btns[i].textContent || '').trim() === label) { btns[i].click(); return true; }
      }
      if (label === '详情') {
        var link = tr.querySelector('.col-name a, .row-link');
        if (link) { link.click(); return true; }
      }
    } catch (e) {}
    return false;
  }

  function metric(label, valTxt) {
    var v = num(valTxt);
    var pct = isFinite(v) ? Math.max(0, Math.min(100, v)) : 0;
    var el = document.createElement('div');
    el.className = 'mini-metric';
    el.innerHTML =
      '<span class="label">' + label + '</span>' +
      '<span class="mc-prog"><span class="mc-prog-outer"><span class="mc-prog-inner" style="width:' + pct + '%;background:' + barColor(v) + '"></span></span></span>' +
      '<span class="mc-prog-txt"></span>';
    el.querySelector('.mc-prog-txt').textContent = (valTxt && valTxt !== '—') ? valTxt : '—';
    return el;
  }

  function card(d) {
    var el = document.createElement('article');
    el.className = 'machine-mini-card mc-anim';
    el.setAttribute('data-mc-name', d.name);

    var head = document.createElement('div');
    head.className = 'mini-header';
    head.innerHTML =
      '<span class="mini-name"></span>' +
      '<button class="mc-mini-edit" type="button" title="编辑" aria-label="编辑">' + ICON_EDIT + '</button>' +
      '<span class="status-dot ' + (d.online ? 'online' : 'offline') + '" title="' + (d.online ? '在线' : '离线') + '"></span>';
    head.querySelector('.mini-name').textContent = d.name;

    var ip = document.createElement('div');
    ip.className = 'mini-ip';
    ip.textContent = (d.ip || '—') + ' | ' + (d.type || '—');

    var ms = document.createElement('div');
    ms.className = 'mini-metrics';
    ms.appendChild(metric('CPU', d.cpu));
    ms.appendChild(metric('MEM', d.mem));
    ms.appendChild(metric('DISK', d.disk));

    el.appendChild(head); el.appendChild(ip); el.appendChild(ms);

    el.addEventListener('click', function () { proxyAction(d.tr, '详情'); });
    head.querySelector('.mc-mini-edit').addEventListener('click', function (e) {
      e.stopPropagation();
      proxyAction(d.tr, '编辑');
    });
    return el;
  }

  // 每张卡片的入场节奏（--i 供 CSS animation-delay 使用；封顶避免长列表尾巴太久）
  function stagger(el, i) { el.style.setProperty('--i', String(Math.min(i, 14))); }

  var _sig = '';
  function signature(rs) {
    return rs.length + '|' + rs.map(function (tr) {
      var t = (tr.textContent || '').replace(/\s+/g, '');
      return t.length + ':' + t.slice(0, 48);
    }).join('~');
  }

  function render(g, rs) {
    g.innerHTML = '';
    if (!rs.length) {
      var e = document.createElement('div');
      e.className = 'mc-card-empty';
      e.textContent = '暂无设备';
      g.appendChild(e);
      return;
    }
    var frag = document.createDocumentFragment();
    rs.forEach(function (tr, i) { var c = card(rowData(tr)); stagger(c, i); frag.appendChild(c); });
    g.appendChild(frag);
  }

  function ensureGrid() {
    var mp = page(); if (!mp) return null;
    var wrap = mp.querySelector('.table-wrap'); if (!wrap) return null;
    var g = document.getElementById(GRID_ID);
    if (!g) {
      g = document.createElement('div');
      g.id = GRID_ID; g.className = 'mc-card-grid';
      wrap.insertAdjacentElement('afterend', g);
    } else if (g.previousElementSibling !== wrap) {
      // Vue 重排后归位（保持紧贴表格容器之后）
      wrap.insertAdjacentElement('afterend', g);
    }
    return g;
  }

  /* 分组视图容器（与卡片网格同级、互斥显示）
     ⚠ 只在 groups 模式调用：list/cards 模式绝不触碰本节点，否则「插入→mutation→sync→再插入」
        会构成 MutationObserver 自循环，把主线程 100% 打满（2026-09-17 实测冻死）。 */
  function ensureGroupBox() {
    var mp = page(); if (!mp) return null;
    var wrap = mp.querySelector('.table-wrap'); if (!wrap) return null;
    var g = document.getElementById(GROUP_ID);
    if (!g) {
      g = document.createElement('div');
      g.id = GROUP_ID; g.className = 'mc-group-grid';
      g.style.display = 'none';           // 先隐藏再插入，避免中间态闪动
      wrap.insertAdjacentElement('afterend', g);
    } else if (!g.isConnected) {
      wrap.insertAdjacentElement('afterend', g);
    }
    return g;
  }

  /* ---------- 分组视图（数据源 /api/advanced/group-stats） ---------- */
  var _gLoaded = 0, _gCache = null, _gFetching = false;
  function loadGroups(cb) {
    // 30s 缓存：切来切去不重复请求
    if (_gCache && (Date.now() - _gLoaded) < 30000) { cb(_gCache); return; }
    if (_gFetching) return;              // 在途请求去重：绝不允许同一轮 sync 反复发起
    _gFetching = true;
    var tk = '';
    try { tk = localStorage.getItem('token') || ''; } catch (e) {}
    var hd = { 'Content-Type': 'application/json' };
    if (tk) hd.Authorization = 'Bearer ' + tk;
    fetch('/api/advanced/group-stats', { headers: hd, cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, body: j }; }); })
      .then(function (res) {
        _gFetching = false;
        if (!res.ok || !res.body || res.body.code !== 0) { cb(null); return; }
        _gCache = res.body.data || []; _gLoaded = Date.now(); cb(_gCache);
      })
      .catch(function () { _gFetching = false; cb(null); });
  }

  function groupCard(g, i) {
    var total = +g.total || 0, online = +g.online || 0;
    var offline = Math.max(0, total - online);
    var rate = total ? Math.round(online / total * 100) : 0;
    var col = rate >= 90 ? C_OK : (rate >= 60 ? C_WARN : C_BAD);
    var el = document.createElement('article');
    el.className = 'machine-mini-card mc-group-card mc-anim';
    el.setAttribute('data-mc-group', g.name || '');
    var head = document.createElement('div');
    head.className = 'mini-header';
    head.innerHTML = '<span class="mini-name"></span>' +
      '<span class="mc-group-rate" style="color:' + col + '"></span>';
    head.querySelector('.mini-name').textContent = g.name || '未分组';
    head.querySelector('.mc-group-rate').textContent = rate + '%';
    var sub = document.createElement('div');
    sub.className = 'mini-ip';
    sub.textContent = '在线 ' + online + ' / 共 ' + total + ' 台' + (offline ? '　离线 ' + offline : '');
    var bar = document.createElement('div');
    bar.className = 'mini-metrics';
    bar.innerHTML = '<span class="label">在线率</span>' +
      '<span class="mc-prog"><span class="mc-prog-outer"><span class="mc-prog-inner" style="width:' + rate + '%;background:' + col + '"></span></span></span>' +
      '<span class="mc-prog-txt"></span>';
    bar.querySelector('.mc-prog-txt').textContent = online + '/' + total;
    el.appendChild(head); el.appendChild(sub); el.appendChild(bar);
    el.addEventListener('click', function () {
      // 点击分组 → 切回列表并把搜索框填为该分组名（复用原生筛选，零后端依赖）
      var inp = document.querySelector('.main-area .machines-page input[type="search"], .main-area .machines-page input[placeholder*="搜索"], .main-area .machines-page .toolbar input');
      if (inp) {
        inp.value = g.name || '';
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
      }
      setView('list'); _sig = ''; sync();
    });
    return el;
  }

  var _gSig = '';
  function renderGroups(box, arr) {
    box.innerHTML = '';
    if (!arr || !arr.length) {
      var e = document.createElement('div');
      e.className = 'mc-card-empty';
      e.textContent = '暂无分组数据';
      box.appendChild(e);
      return;
    }
    var frag = document.createDocumentFragment();
    arr.forEach(function (g, i) {
      var c = groupCard(g, i); stagger(c, i); frag.appendChild(c);
    });
    box.appendChild(frag);
  }

  function applyView() {
    var mp = page(); if (!mp) return;
    var v = getView();
    var wrap = mp.querySelector('.table-wrap');
    var g = document.getElementById(GRID_ID);
    var gb = document.getElementById(GROUP_ID);
    /* ⚠ 只在值真的变化时写 style：写同值虽不触发 mutation（style 属性仍算 mutation），
       但会白白制造一次属性变更 → 配合 MutationObserver 放大成抖动。 */
    if (wrap) { var wd = (v === 'list') ? '' : 'none'; if (wrap.style.display !== wd) wrap.style.display = wd; }
    if (g) { var gd = (v === 'cards') ? '' : 'none'; if (g.style.display !== gd) g.style.display = gd; }
    if (gb) { var bd = (v === 'groups') ? '' : 'none'; if (gb.style.display !== bd) gb.style.display = bd; }
    var sw = document.getElementById(ID);
    if (sw) {
      Array.prototype.forEach.call(sw.querySelectorAll('.mc-vs-btn'), function (b) {
        b.classList.toggle('is-active', b.getAttribute('data-v') === v);
      });
    }
  }

  function ensureSwitch() {
    var mp = page(); if (!mp) return;
    var ph = mp.querySelector('.page-header'); if (!ph) return;
    if (document.getElementById(ID)) return;
    var sw = document.createElement('div');
    sw.id = ID; sw.className = 'mc-view-switch';
    sw.setAttribute('role', 'group');
    sw.setAttribute('aria-label', '视图切换');
    sw.innerHTML =
      '<button class="mc-vs-btn" type="button" data-v="list" title="列表视图">' + ICON_LIST + '</button>' +
      '<button class="mc-vs-btn" type="button" data-v="cards" title="卡片视图">' + ICON_CARDS + '</button>' +
      '<button class="mc-vs-btn" type="button" data-v="groups" title="分组视图">' + ICON_GROUPS + '</button>';
    sw.addEventListener('click', function (e) {
      var b = (e.target && e.target.closest) ? e.target.closest('.mc-vs-btn') : null;
      if (!b) return;
      var v = b.getAttribute('data-v');
      if (v === getView()) return;
      setView(v); _sig = ''; _gSig = ''; sync();
    });
    ph.appendChild(sw);
  }

  function sync() {
    var path = location.pathname.replace(/\/$/, '');
    if (path !== '/machines') {
      var sw = document.getElementById(ID); if (sw && sw.parentNode) sw.parentNode.removeChild(sw);
      var g0 = document.getElementById(GRID_ID); if (g0 && g0.parentNode) g0.parentNode.removeChild(g0);
      var gb0 = document.getElementById(GROUP_ID); if (gb0 && gb0.parentNode) gb0.parentNode.removeChild(gb0);
      _sig = ''; _gSig = '';
      return false;
    }
    if (!page()) return false;
    ensureSwitch();
    var v = getView();
    /* ⚠ 顺序很重要：只在各自的模式下创建/渲染对应容器，绝不在 list 模式碰它们
       （否则容器插入/layout 会造成 mutation → schedule → sync 自循环，主线程冻死） */
    if (v === 'cards') {
      var g = ensureGrid();
      if (g) {
        var rs = rows();
        var sig = signature(rs);
        if (sig !== _sig) { _sig = sig; render(g, rs); }
      }
    } else if (v === 'groups') {
      var gb = ensureGroupBox();
      if (gb) {
        /* 数据签名：仅当缓存内容或时间戳变化才重渲染，避免 observer 自循环 */
        var sigNow = String(_gCache ? _gCache.length : -1) + '|' + (_gLoaded || 0);
        if (sigNow !== _gSig) {
          if (_gCache) {
            _gSig = sigNow;
            renderGroups(gb, _gCache);
          } else {
            loadGroups(function (arr) {
              var box = document.getElementById(GROUP_ID);
              if (!box) return;
              _gSig = String(arr ? arr.length : -1) + '|' + (_gLoaded || 0);
              renderGroups(box, arr);
              applyView();
            });
          }
        }
      }
    }
    applyView();
    return true;
  }

  var timer = null;
  function schedule() {
    sync();
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; sync(); }, 200);
  }

  function boot() {
    try {
      schedule();
      var mo = new MutationObserver(schedule);
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('popstate', schedule);
  var ps = history.pushState;
  if (ps) {
    history.pushState = function () { var r = ps.apply(this, arguments); setTimeout(schedule, 60); return r; };
  }
})();


/* ══ MC-ALERT-STATS 告警日志顶部总结卡片 ══ */
/* ===MC-ALERT-STATS 2026-09-16===
 * 需求：告警日志 /alerts 顶部加一排总结卡片（与设备管理 / 监控总览同风格），表格保持表格。
 * - 复用平台既有 .stat-grid / .stat-card（mc CSS 已统一风格），零新增 CSS
 * - 口径＝**全部告警**（与页头「N 条未处理」/ 分页「N 条记录」自洽），不随筛选变化
 * - 数据源＝GET /api/alerts/?limit=500（与页面自身同端点），30s 缓存；标记解决后自动重取
 * - 数字 count-up 650ms；prefers-reduced-motion 下直接赋值
 * - 位置：.alerts-page > .page-header 之后、工具栏之前（与设备管理一致）
 */
(function () {
  'use strict';
  var ID = 'mc-alert-stats';
  var ICONS = {
    pending: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><path d="M12 7.5v5l3.6 2.1"></path></svg>',
    critical: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.4 21.2 19.6H2.8z"></path><line x1="12" y1="9.4" x2="12" y2="13.8"></line><line x1="12" y1="16.6" x2="12.01" y2="16.6"></line></svg>',
    warning: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="7.4" x2="12" y2="13"></line><line x1="12" y1="16.4" x2="12.01" y2="16.4"></line></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="11" x2="12" y2="16.4"></line><line x1="12" y1="7.6" x2="12.01" y2="7.6"></line></svg>'
  };

  function page() { return document.querySelector('.main-area .alerts-page'); }
  function reduced() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion:reduce)').matches);
  }

  // ---- 数据：/api/alerts/?limit=500，30s 缓存 ----
  var _cache = null, _cacheAt = 0, _q = null;
  function load(force, cb) {
    var now = Date.now();
    if (!force && _cache && (now - _cacheAt) < 30000) { cb(_cache); return; }
    if (_q) { _q.push(cb); return; }
    _q = [cb];
    var tk = '';
    try { tk = localStorage.getItem('token') || ''; } catch (e) {}
    var hd = { 'Content-Type': 'application/json' };
    if (tk) hd.Authorization = 'Bearer ' + tk;
    var done = function (arr) {
      var q = _q; _q = null;
      q.forEach(function (f) { try { f(arr); } catch (e) {} });
    };
    fetch('/api/alerts/?limit=500', { headers: hd })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var arr = Array.isArray(d) ? d : (d && (d.items || d.data)) || [];
        _cache = arr; _cacheAt = Date.now();
        done(arr);
      })
      .catch(function () { done(null); });
  }

  function tally(arr) {
    if (!arr) return null;
    var c = { total: 0, pending: 0, critical: 0, warning: 0, info: 0 };
    arr.forEach(function (a) {
      c.total++;
      var lvl = a && a.alert_level ? String(a.alert_level) : '';
      if (lvl === 'critical' || lvl === 'error') c.critical++;
      else if (lvl === 'warning') c.warning++;
      else if (lvl === 'info') c.info++;
      if (!a || a.status !== 'resolved') c.pending++;
    });
    return c;
  }

  function pct(n, total) { return total ? Math.round((n / total) * 100) : 0; }
  /* 同值不写：避免 textContent 赋值自激 MutationObserver 循环（见 countUp 注释） */
  function setTxt(el, s) { if (el && el.textContent !== s) el.textContent = s; }

  // ---- 卡片 ----
  function card(label, sub, ico, bar) {
    var el = document.createElement('article');
    el.className = 'stat-card mc-anim';
    if (bar) el.style.setProperty('--bar', bar);
    el.innerHTML =
      '<div class="stat-top"><span class="stat-icon">' + ico + '</span></div>' +
      '<p class="stat-value">0</p>' +
      '<p class="stat-label">' + label + '</p>' +
      '<p class="stat-sub">' + (sub || '') + '</p>';
    return el;
  }

  function countUp(el, to) {
    /* ⚠ 值未变则不写 DOM（2026-09-17）：给 textContent 赋**同值**也会产生 mutation，
        会自触发 200ms 防抖 → schedule() → run() → update() → 再赋值 → **永久 5Hz 自激循环**，
        页面永远不"静默"（实测 /machines、/alerts 静默等待 8s 必然超时、每秒 5 次突变批次）。 */
    if (el.textContent === String(to)) return;
    var from = parseInt(String(el.textContent || '0').replace(/[^\d-]/g, ''), 10);
    if (isNaN(from)) from = 0;
    if (reduced() || from === to) { el.textContent = String(to); return; }
    var dur = 650, t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    function step(t) {
      var p = Math.min(1, (t - t0) / dur);
      var e = 1 - Math.pow(1 - p, 3);
      el.textContent = String(Math.round(from + (to - from) * e));
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  function build() {
    var g = document.createElement('div');
    g.className = 'stat-grid';
    g.id = ID;
    g.appendChild(card('未处理', '', ICONS.pending, 'var(--mc-bar-1)'));
    g.appendChild(card('严重', '', ICONS.critical, 'var(--mc-bar-4)'));
    g.appendChild(card('警告', '', ICONS.warning, 'var(--mc-bar-3)'));
    g.appendChild(card('信息', '', ICONS.info, 'var(--mc-bar-6)'));
    return g;
  }

  function update(arr) {
    var g = document.getElementById(ID);
    if (!g) return;
    var c = tally(arr);
    if (!c) return;
    var vs = g.querySelectorAll('.stat-value');
    var ss = g.querySelectorAll('.stat-sub');
    if (vs.length < 4) return;
    countUp(vs[0], c.pending);
    countUp(vs[1], c.critical);
    countUp(vs[2], c.warning);
    countUp(vs[3], c.info);
    setTxt(ss[0], '共 ' + c.total + ' 条');
    setTxt(ss[1], '占比 ' + pct(c.critical, c.total) + '%');
    setTxt(ss[2], '占比 ' + pct(c.warning, c.total) + '%');
    setTxt(ss[3], '占比 ' + pct(c.info, c.total) + '%');
  }

  // ---- 挂载 ----
  function sync() {
    if (location.pathname.replace(/\/$/, '') !== '/alerts') {
      var old = document.getElementById(ID);
      if (old && old.parentNode) old.parentNode.removeChild(old);
      _sig = null;
      return false;
    }
    var mp = page();
    if (!mp) return false;
    if (!document.getElementById(ID)) {
      var ph = mp.querySelector('.page-header');
      var g = build();
      if (ph && ph.parentNode === mp) ph.insertAdjacentElement('afterend', g);
      else mp.insertBefore(g, mp.firstChild);
    }
    return true;
  }

  // 状态列签名：标记解决 / 翻页后变化 → 重新取数（30s 缓存兜底防抖）
  var _sig = null;
  function statusSig() {
    var mp = page();
    if (!mp) return '';
    return Array.prototype.slice.call(mp.querySelectorAll('.table-wrap tbody tr .col-status'))
      .map(function (e) { return (e.textContent || '').trim(); }).join('|');
  }

  function run() {
    if (!sync()) return;
    var sig = statusSig();
    if (_sig === null) { _sig = sig; load(false, update); return; }
    if (sig !== _sig) { _sig = sig; load(false, update); return; }
    // 未变化：仅用缓存刷新一次（首次渲染 / Vue 重抹后补回）
    load(false, update);
  }

  var timer = null, confirm = null;
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; run(); }, 200);
    // DOM 常分批渲染：稍后再确认一次，避免停在未稳定的中间态
    if (confirm) clearTimeout(confirm);
    confirm = setTimeout(function () { confirm = null; run(); }, 800);
  }

  function boot() {
    try {
      run();
      var mo = new MutationObserver(schedule);
      mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('popstate', schedule);
  var ps = history.pushState;
  if (ps) {
    history.pushState = function () { var r = ps.apply(this, arguments); setTimeout(schedule, 60); return r; };
  }
})();

/* ══ MC-MD-COMPARE 设备详情「对比」panel ══ */
/* ===MC-MD-COMPARE 2026-09-17 设备详情同环比===
 * 目标：把后端早已就绪但前端无入口的两个接口接上设备详情页 /monitor/:id
 *   GET /api/advanced/compare/{id}?metric=&period=   → 本期 vs 上期 曲线 + 均值 + 变化率
 *   GET /api/advanced/baseline/{id}                  → 14 天基线 mean/std（3 指标）
 * 载体：原生 .detail-page 下的 .chart-row（2 列网格）末尾追加一个 <section class="chart-panel">
 *  - 复用原生 .chart-panel/.chart-header/.chart-title 视觉（零视觉割裂）
 *  - 图形自绘 SVG（原生图是 ECharts 实例，外部脚本无法安全复用其 option）
 *  - 不引入任何新依赖、不做全局样式覆盖
 * 安全：所有网络请求带 Bearer；异常一律静默降级为占位文案，绝不抛错影响原生页面
 */
(function () {
  'use strict';

  var HOST_ID = 'mc-md-compare';
  var PAGE_SEL = '.main-area .detail-page';
  var ROW_SEL = '.chart-row';

  var METRICS = [
    { k: 'cpu_percent', label: 'CPU', color: '#3b82f6' },
    { k: 'memory_percent', label: '内存', color: '#a855f7' },
    { k: 'disk_percent', label: '磁盘', color: '#f59e0b' }
  ];
  var PERIODS = [
    { k: '24h', label: '24h' },
    { k: '7d', label: '7d' },
    { k: '30d', label: '30d' }
  ];
  var BAD = '#f87171', GOOD = '#34d399', NEU = '#94a3b8';

  var ST = { metric: 'cpu_percent', period: '24h', loading: false, id: 0, data: null, sig: '' };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function authHeaders() {
    var t = '';
    try { t = localStorage.getItem('token') || ''; } catch (e) {}
    return t ? { Authorization: 'Bearer ' + t } : {};
  }
  function pathId() {
    var m = (location.pathname || '').match(/\/monitor\/(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  }
  function num(v) { return (typeof v === 'number' && isFinite(v)) ? v : 0; }
  function fmt(v, d) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    return n.toFixed(d == null ? 1 : d);
  }

  /* ── 自绘 SVG 折线图：本期实线 + 上期虚线，纵轴自适应，含警戒/严重参考线 ── */
  function chartSVG(cur, prev, color) {
    var W = 660, H = 190, PL = 42, PR = 14, PT = 12, PB = 24;
    var iw = W - PL - PR, ih = H - PT - PB;
    var series = [];
    (cur || []).forEach(function (p) { series.push(num(p.value)); });
    (prev || []).forEach(function (p) { series.push(num(p.value)); });
    if (!series.length) return '';

    var mn = Math.min.apply(null, series), mx = Math.max.apply(null, series);
    if (mx <= 0) { mx = 1; }
    var pad = (mx - mn) * 0.12 || 1;
    var lo = Math.max(0, mn - pad), hi = mx + pad;
    var span = (hi - lo) || 1;

    function X(i, n) { return PL + (n <= 1 ? iw / 2 : iw * i / (n - 1)); }
    function Y(v) { return PT + ih - ih * (Math.max(lo, Math.min(hi, v)) - lo) / span; }
    function d(pts) {
      if (!pts.length) return '';
      return pts.map(function (p, i) {
        return (i ? 'L' : 'M') + X(i, pts.length).toFixed(1) + ' ' + Y(num(p.value)).toFixed(1);
      }).join(' ');
    }

    var g = [];
    // 网格 + 纵轴刻度（5 档）
    for (var t = 0; t <= 4; t++) {
      var yv = lo + span * t / 4, y = Y(yv);
      g.push('<line x1="' + PL + '" y1="' + y.toFixed(1) + '" x2="' + (W - PR) + '" y2="' + y.toFixed(1) +
        '" stroke="currentColor" stroke-opacity="0.10" stroke-width="1"/>');
      g.push('<text x="' + (PL - 7) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" font-size="10" fill="currentColor" fill-opacity="0.45">' +
        esc(fmt(yv, 0)) + '</text>');
    }
    // 警戒(60)/严重(80) 参考线
    [[60, BAD, '0.45'], [80, BAD, '0.55']].forEach(function (r) {
      if (r[0] < lo || r[0] > hi) return;
      var y = Y(r[0]);
      g.push('<line x1="' + PL + '" y1="' + y.toFixed(1) + '" x2="' + (W - PR) + '" y2="' + y.toFixed(1) +
        '" stroke="' + r[1] + '" stroke-opacity="' + r[2] + '" stroke-width="1" stroke-dasharray="4 4"/>');
    });
    // 上期（虚线、低透明度）
    if (prev && prev.length) {
      g.push('<path d="' + d(prev) + '" fill="none" stroke="' + NEU + '" stroke-opacity="0.75" stroke-width="1.5" stroke-dasharray="5 4" stroke-linejoin="round" stroke-linecap="round"/>');
    }
    // 本期（实线 + 渐变面积）
    if (cur && cur.length) {
      var gid = 'mcg-' + Math.abs((ST.id * 31 + (color || '').length));
      var area = d(cur) + ' L' + X(cur.length - 1, cur.length).toFixed(1) + ' ' + (PT + ih) +
        ' L' + X(0, cur.length).toFixed(1) + ' ' + (PT + ih) + ' Z';
      g.unshift('<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" stop-color="' + color + '" stop-opacity="0.30"/>' +
        '<stop offset="100%" stop-color="' + color + '" stop-opacity="0.02"/></linearGradient></defs>');
      g.push('<path d="' + area + '" fill="url(#' + gid + ')"/>');
      g.push('<path d="' + d(cur) + '" fill="none" stroke="' + color + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>');
      // 末点高亮
      g.push('<circle cx="' + X(cur.length - 1, cur.length).toFixed(1) + '" cy="' + Y(num(cur[cur.length - 1].value)).toFixed(1) + '" r="3" fill="' + color + '"/>');
    }
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '" preserveAspectRatio="none" style="display:block;overflow:visible">' + g.join('') + '</svg>';
  }

  /* ── 骨架 ── */
  function shell() {
    var mt = METRICS.map(function (m) {
      return '<button type="button" class="mdc-seg" data-metric="' + m.k + '"' +
        (ST.metric === m.k ? ' data-on="1"' : '') + '>' + esc(m.label) + '</button>';
    }).join('');
    var pt = PERIODS.map(function (p) {
      return '<button type="button" class="mdc-tab" data-period="' + p.k + '"' +
        (ST.period === p.k ? ' data-on="1"' : '') + '>' + esc(p.label) + '</button>';
    }).join('');
    return '' +
      '<div class="mdc-head">' +
        '<div class="mdc-title-wrap"><h4 class="chart-title mdc-title">同环比对比</h4>' +
          '<span class="mdc-legend"><i class="mdc-l1"></i>本期<i class="mdc-l2"></i>上期</span>' +
        '</div>' +
        '<div class="mdc-ctrl"><div class="mdc-segs">' + mt + '</div>' +
          '<div class="time-tabs mdc-tabs">' + pt + '</div></div>' +
      '</div>' +
      '<div class="mdc-body" id="mc-mdc-body"><div class="mdc-empty">加载中…</div></div>';
  }

  /* ── 渲染体（KPI 三卡 + 曲线 + 基线） ── */
  function body() {
    var d = ST.data;
    if (!d) return '<div class="mdc-empty">暂无对比数据</div>';
    if (d.error) return '<div class="mdc-empty">数据获取失败：' + esc(d.error) + '</div>';
    var m = null;
    for (var i = 0; i < METRICS.length; i++) if (METRICS[i].k === ST.metric) m = METRICS[i];
    var chg = num(d.change_pct);
    var trend = d.trend || 'stable';
    var cCol = trend === 'up' ? BAD : trend === 'down' ? GOOD : NEU;
    var arrow = trend === 'up' ? '▲' : trend === 'down' ? '▼' : '—';

    var kpis = [
      { k: '本期均值', v: fmt(d.avg_current) + '%', s: (ST.data && d.current_series ? (d.current_series.length + ' 个采样点') : '') , c: m ? m.color : '' },
      { k: '上期均值', v: fmt(d.avg_previous) + '%', s: (d.previous_series ? (d.previous_series.length + ' 个采样点') : ''), c: NEU },
      { k: '环比变化', v: arrow + ' ' + (chg > 0 ? '+' : '') + fmt(chg) + '%', s: trend === 'up' ? '上升' : trend === 'down' ? '下降' : '平稳', c: cCol }
    ].map(function (x) {
      return '<div class="mdc-kpi"><span class="mdc-kpi-k">' + esc(x.k) + '</span>' +
        '<span class="mdc-kpi-v" style="color:' + (x.c || 'inherit') + '">' + esc(x.v) + '</span>' +
        '<span class="mdc-kpi-s">' + esc(x.s) + '</span></div>';
    }).join('');

    var svg = chartSVG(d.current_series, d.previous_series, m ? m.color : '#3b82f6');
    var chart = svg || '<div class="mdc-empty" style="height:190px;display:flex;align-items:center;justify-content:center">该周期无采样数据</div>';

    // 基线（14 天 mean/std）小表
    var b = ST.baseline || {};
    var bl = METRICS.map(function (x) {
      var o = b[x.k] || {};
      var mean = o.mean != null ? fmt(o.mean) : '—';
      var std = o.std != null ? fmt(o.std) : '—';
      return '<div class="mdc-bl"><i style="background:' + x.color + '"></i>' +
        '<span class="mdc-bl-n">' + esc(x.label) + '</span>' +
        '<span class="mdc-bl-v">μ ' + esc(mean) + '</span>' +
        '<span class="mdc-bl-v2">σ ' + esc(std) + '</span></div>';
    }).join('');

    return '<div class="mdc-kpis">' + kpis + '</div>' +
      '<div class="mdc-chart">' + chart + '</div>' +
      '<div class="mdc-baseline"><span class="mdc-bl-h">14 天基线</span>' + bl + '</div>';
  }

  function paintBody() {
    var el = document.getElementById('mc-mdc-body');
    if (!el) return;
    var html = body();
    if (el.innerHTML !== html) el.innerHTML = html;
  }

  /* ── 取数 ── */
  function load(baselineToo) {
    if (!ST.id) return;
    var my = ST.id + '|' + ST.metric + '|' + ST.period;
    ST.loading = true; ST.sig = my;
    var url = '/api/advanced/compare/' + ST.id + '?metric=' + encodeURIComponent(ST.metric) + '&period=' + encodeURIComponent(ST.period);
    fetch(url, { headers: authHeaders() })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (ST.sig !== my) return; // 过期响应丢弃
        var d = (j && j.data) ? j.data : { error: (j && j.msg) || '响应异常' };
        if (d.error) d.error = String(d.error).slice(0, 120);
        ST.data = d; ST.loading = false;
        paintBody();
      })
      .catch(function (e) {
        if (ST.sig !== my) return;
        ST.data = { error: '网络错误' }; ST.loading = false; paintBody();
      });
    if (baselineToo) {
      fetch('/api/advanced/baseline/' + ST.id, { headers: authHeaders() })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (ST.sig !== my) return;
          ST.baseline = (j && j.data) ? j.data : {};
          paintBody();
        })
        .catch(function () {});
    }
  }

  /* ── 挂载/替换 ── */
  function host() {
    var dp = document.querySelector(PAGE_SEL);
    if (!dp) return null;
    return dp.querySelector('#' + HOST_ID);
  }

  function mount() {
    var id = pathId();
    if (!id) { unmount(); return; }
    var dp = document.querySelector(PAGE_SEL);
    if (!dp) return;
    var row = dp.querySelector(ROW_SEL);
    if (!row) return; // 图表区没渲染完，等下轮

    var h = document.getElementById(HOST_ID);
    if (h && h.parentElement === row) {
      if (ST.id !== id) { ST.id = id; ST.data = null; ST.baseline = null; paint(); load(true); }
      return;
    }
    if (h && h.parentElement !== row) h.parentNode.removeChild(h);

    ST.id = id; ST.data = null; ST.baseline = null;
    var sec = document.createElement('section');
    sec.className = 'chart-panel mdc-panel';
    sec.id = HOST_ID;
    sec.setAttribute('data-v-mdc', '1');
    sec.innerHTML = '<div class="mdc-head"><div class="mdc-title-wrap"><h4 class="chart-title mdc-title">同环比对比</h4></div><div class="mdc-ctrl"></div></div><div class="mdc-body" id="mc-mdc-body"><div class="mdc-empty">加载中…</div></div>';
    row.appendChild(sec);
    paint();
    load(true);
  }

  function paint() {
    var sec = document.getElementById(HOST_ID);
    if (!sec) return;
    var head = sec.querySelector('.mdc-head');
    if (head) {
      // 仅重建头部控件（保留 body 节点身份，避免闪烁）
      var wrap = sec.querySelector('.mdc-title-wrap');
      var ctrl = sec.querySelector('.mdc-ctrl');
      if (wrap && !wrap.querySelector('.mdc-legend')) {
        wrap.insertAdjacentHTML('beforeend', '<span class="mdc-legend"><i class="mdc-l1"></i>本期<i class="mdc-l2"></i>上期</span>');
      }
      if (ctrl && !ctrl.children.length) {
        var mt = METRICS.map(function (m) {
          return '<button type="button" class="mdc-seg" data-metric="' + m.k + '"' + (ST.metric === m.k ? ' data-on="1"' : '') + '>' + esc(m.label) + '</button>';
        }).join('');
        var pt = PERIODS.map(function (p) {
          return '<button type="button" class="mdc-tab" data-period="' + p.k + '"' + (ST.period === p.k ? ' data-on="1"' : '') + '>' + esc(p.label) + '</button>';
        }).join('');
        ctrl.innerHTML = '<div class="mdc-segs">' + mt + '</div><div class="time-tabs mdc-tabs">' + pt + '</div>';
      }
    }
    paintBody();
  }

  function syncSeg() {
    var sec = document.getElementById(HOST_ID);
    if (!sec) return;
    Array.prototype.forEach.call(sec.querySelectorAll('.mdc-seg'), function (b) {
      if (b.getAttribute('data-metric') === ST.metric) b.setAttribute('data-on', '1');
      else b.removeAttribute('data-on');
    });
    Array.prototype.forEach.call(sec.querySelectorAll('.mdc-tab'), function (b) {
      if (b.getAttribute('data-period') === ST.period) b.setAttribute('data-on', '1');
      else b.removeAttribute('data-on');
    });
  }

  function unmount() {
    var h = document.getElementById(HOST_ID);
    if (h && h.parentNode) h.parentNode.removeChild(h);
    ST.id = 0; ST.data = null; ST.baseline = null;
  }

  /* ── 事件（委托在 document，避免 Vue 重渲染后失效） ── */
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !t.closest) return;
    var seg = t.closest('#' + HOST_ID + ' .mdc-seg');
    if (seg) {
      var mk = seg.getAttribute('data-metric');
      if (mk && mk !== ST.metric) { ST.metric = mk; syncSeg(); load(false); }
      return;
    }
    var tab = t.closest('#' + HOST_ID + ' .mdc-tab');
    if (tab) {
      var pk = tab.getAttribute('data-period');
      if (pk && pk !== ST.period) { ST.period = pk; syncSeg(); load(false); }
      return;
    }
  }, true);

  /* ── 路由感知的巡检（含 Vue 重渲染自愈） ── */
  var timer = null, confirm = null;
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; mount(); }, 180);
    if (confirm) clearTimeout(confirm);
    confirm = setTimeout(function () { confirm = null; mount(); }, 900);
  }

  var _last = location.pathname;
  function boot() {
    try {
      mount();
      var mo = new MutationObserver(schedule);
      mo.observe(document.body, { childList: true, subtree: true });
      // 1s 巡检：路由变化 / Vue 重抹 都能自愈；非详情页自动卸载
      setInterval(function () {
        if (location.pathname !== _last) { _last = location.pathname; schedule(); return; }
        if (pathId() && !document.getElementById(HOST_ID)) schedule();
        if (!pathId() && document.getElementById(HOST_ID)) unmount();
      }, 1000);
    } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('popstate', schedule);
  var _ps = history.pushState;
  if (_ps) {
    history.pushState = function () { var r = _ps.apply(this, arguments); setTimeout(schedule, 60); return r; };
  }
})();

/* ══ MC-DISK-PRED 监控总览「磁盘预测」卡片 ══ */
/* ===MC-DISK-PRED 2026-09-24 监控总览磁盘预测卡片补渲染===
 * 现象：/ 监控总览 →「磁盘预测」卡片恒显示「暂无磁盘预测数据」，而徽章却写着「正常」。
 * 根因（实测确认）：原生 Dashboard-8x13GnIL.js 的 es() 只保留
 *     x = disk.predictions.filter(p => p.status === "critical" || p.status === "warning")
 *   ⇒ 过滤后 0 条就渲染 .state-empty「暂无磁盘预测数据」。
 *   但后端 GET /api/advanced/dashboard-summary?days=7 实测返回 26 条预测，
 *   status 分布 healthy:21 / insufficient:4 / notice:1，critical 与 warning 均为 0。
 *   唯一需要关注的 zhumy-test-1.101（日均增长 1.31%、预计 58 天写满）落在后端
 *   明确定义的 notice 档（≤90 天），被前端静默丢弃
 *   ⇒「有数据但都不紧急」被误报成「无数据」。
 * 方案：接管 .disk-panel 的明细区，渲染
 *   ① critical / warning / notice 三档（按严重度 + 剩余天数排序，复用原生类名）；
 *   ② 三档皆空时显示「N 台设备磁盘趋势正常 + 另有 M 台数据不足 + 使用率 Top3」，
 *      不再谎报暂无数据，也不把「数据不足」算进「正常」；
 *   ③ 徽章按最高等级改写（bad「N 紧急」/ warn「N 关注」/ ok「正常」，
 *      warn 档原生 CSS .sla-badge.warn 已存在，无需新增）。
 * 安全：自建节点独立承载明细，原生节点只隐藏不删除（避免 Vue patch 锚点引用失效）；
 *       data-mc-sig 同值不写，防 MutationObserver 自循环；异常一律静默降级。
 */
(function () {
  'use strict';

  var API = '/api/advanced/disk-predictions';
  var PANEL_SEL = '.main-area .dashboard .disk-panel';
  var CACHE_MS = 60000;

  var ST = { data: null, ts: 0, inflight: false };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function authHeaders() {
    var t = '';
    try { t = localStorage.getItem('token') || ''; } catch (e) {}
    return t ? { Authorization: 'Bearer ' + t } : {};
  }
  function fmt(v, d) {
    var n = Number(v);
    return isFinite(n) ? n.toFixed(d == null ? 1 : d) : '—';
  }
  function rank(s) { return s === 'critical' ? 0 : s === 'warning' ? 1 : s === 'notice' ? 2 : 3; }
  function dOf(p) { return p.days_until_full == null ? 1e9 : Number(p.days_until_full); }
  function pct(p) { return Number(p.current_disk_pct) || 0; }

  /* ── 数据整形：一次算出「需关注列表 / 使用率 Top3 / 徽章文案」 ── */
  function shape(data) {
    var preds = (data && data.predictions) || [];
    var att = preds.filter(function (p) { return rank(p.status) < 3; });
    att.sort(function (a, b) {
      var ra = rank(a.status), rb = rank(b.status);
      if (ra !== rb) return ra - rb;
      var da = dOf(a), db = dOf(b);
      if (da !== db) return da - db;
      return pct(b) - pct(a);
    });
    var top = preds.filter(function (p) { return p.status !== 'insufficient'; })
      .sort(function (a, b) { return pct(b) - pct(a); })
      .slice(0, 3);
    var s = (data && data.summary) || {};
    var cnt = function (k) { return att.filter(function (p) { return p.status === k; }).length; };
    var n = {
      critical: s.critical == null ? cnt('critical') : s.critical,
      warning: s.warnings == null ? cnt('warning') : s.warnings,
      notice: s.notices == null ? cnt('notice') : s.notices
    };
    var badge = n.critical > 0
      ? { cls: 'sla-badge bad', txt: n.critical + ' 紧急' }
      : (n.warning + n.notice) > 0
        ? { cls: 'sla-badge warn', txt: (n.warning + n.notice) + ' 关注' }
        : { cls: 'sla-badge ok', txt: '正常' };
    /* ⛔ insufficient（数据不足 / 口径刚变更）必须单独计数：
     *   它既不是「需关注」也不是「趋势正常」，兜底文案若不提它，
     *   就会出现「10 台没数据却写全部 27 台正常」的谎报。
     *   与后端 all_disk_predictions() 的 summary.insufficient 同口径，缺失时本地兜底计算。 */
    var insuf = s.insufficient == null
      ? preds.filter(function (p) { return p.status === 'insufficient'; }).length
      : s.insufficient;
    return {
      att: att, top: top, badge: badge, insufficient: insuf,
      total: s.total == null ? preds.length : s.total
    };
  }

  /* ── 单行渲染：复刻原生 .disk-alert 结构，仅多一个 notice 修饰类 ── */
  function rowHTML(p) {
    var cls = 'disk-alert';
    if (p.status === 'critical') cls += ' critical';
    else if (p.status === 'warning') cls += ' warning';
    else if (p.status === 'notice') cls += ' notice';
    var h = '<div class="' + cls + '" title="' + esc(p.prediction) + '">'
      + '<span class="disk-name">' + esc(p.machine_name) + '</span>'
      + '<span class="disk-pct">' + fmt(p.current_disk_pct, 1) + '%</span>';
    if (p.days_until_full != null) h += '<span class="disk-days">' + fmt(p.days_until_full, 0) + '天</span>';
    h += '<span class="disk-msg">' + esc(p.prediction) + '</span></div>';
    return h;
  }

  function trendTxt(p) {
    if (p.trend === 'down') return '趋势下降';
    if (p.trend === 'stable' || !p.daily_growth_pct) return '趋势平稳';
    return '日均 +' + fmt(p.daily_growth_pct, 3) + '%';
  }

  /* ── 全正常时的兜底内容：明确「有数据、都健康」，并给出使用率 Top3 ── */
  function okHTML(s) {
    /* ⛔ 不能无条件写「全部 N 台正常」：数据不足的机器只是「没结论」，
     *   统计算进正常就是谎报（2026-09-24 实测 27 台中 10 台 insufficient）。
     *   有不足时改报「X 台趋势正常 + 另有 Y 台数据不足，暂不外推」。 */
    var insuf = s.insufficient || 0;
    var okN = Math.max(0, (s.total || 0) - insuf);
    var h = '<div class="mc-disk-ok">'
      + '<span class="mc-disk-ok-t">'
      + (insuf ? okN + ' 台设备磁盘趋势正常' : '全部 ' + s.total + ' 台设备磁盘趋势正常')
      + '</span>'
      + '<span class="mc-disk-ok-d">'
      + (insuf ? '另有 ' + insuf + ' 台数据不足，暂不外推' : '近 30 天无显著增长，暂无写满风险')
      + '</span></div>';
    if (s.top.length) {
      h += '<div class="mc-disk-top"><span class="mc-disk-top-h">使用率 Top' + s.top.length + '</span>'
        + s.top.map(function (p) {
            return '<div class="mc-disk-top-i">'
              + '<span class="disk-name">' + esc(p.machine_name) + '</span>'
              + '<span class="disk-pct">' + fmt(p.current_disk_pct, 1) + '%</span>'
              + '<span class="mc-disk-top-t">' + trendTxt(p) + '</span></div>';
          }).join('')
        + '</div>';
    }
    return h;
  }

  function hasContent(s) { return !!(s && (s.att.length || s.total)); }

  function isHost(el) { return el && el.className && String(el.className).indexOf('mc-disk-host') >= 0; }

  /* 原生节点只隐藏不删除：Vue patch 的锚点引用仍在，重渲染不会炸 */
  function setHidden(panel, on) {
    Array.prototype.forEach.call(panel.children, function (el) {
      if (el.classList.contains('panel-title') || isHost(el)) return;
      var want = on ? 'none' : '';
      if (el.style.display !== want) el.style.display = want;
    });
  }

  function apply() {
    var s = ST.data;
    if (!s) return;
    var panel = document.querySelector(PANEL_SEL);
    if (!panel) return;

    /* ① 徽章：按最高等级改写 */
    var badge = panel.querySelector('.panel-title .sla-badge');
    if (badge) {
      if (badge.className !== s.badge.cls) badge.className = s.badge.cls;
      if ((badge.textContent || '') !== s.badge.txt) badge.textContent = s.badge.txt;
    }

    /* ② 明细：统一自建节点承载，原生行/空态一律让位 */
    var html = hasContent(s) ? (s.att.length ? s.att.map(rowHTML).join('') : okHTML(s)) : '';
    if (!html) {                                   // 后端确实无预测数据 ⇒ 还原原生空态
      var old = panel.querySelector('.mc-disk-host');
      if (old && old.parentNode) old.parentNode.removeChild(old);
      setHidden(panel, false);
      return;
    }
    var host = panel.querySelector('.mc-disk-host');
    if (!host) {
      host = document.createElement('div');
      host.className = 'mc-disk-host';
      var title = panel.querySelector('.panel-title');
      if (title && title.nextSibling) panel.insertBefore(host, title.nextSibling);
      else panel.appendChild(host);
    }
    var sig = s.badge.cls + '|' + s.badge.txt + '|' + html;
    if (host.getAttribute('data-mc-sig') !== sig) {
      host.setAttribute('data-mc-sig', sig);
      host.innerHTML = html;
    }
    setHidden(panel, true);
  }

  var _timer = null, _cfm = null;
  function schedule() {
    if (_timer) clearTimeout(_timer);
    _timer = setTimeout(function () { _timer = null; run(); }, 220);
    if (_cfm) clearTimeout(_cfm);
    _cfm = setTimeout(function () { _cfm = null; run(); }, 900);
  }

  function needFetch() {
    if (ST.inflight) return;
    if (ST.data && Date.now() - ST.ts < CACHE_MS) return;
    ST.inflight = true;
    fetch(API, { headers: authHeaders(), credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (j && j.code === 0 && j.data && j.data.predictions) {
          ST.data = shape(j.data);
          ST.ts = Date.now();
        }
      })
      .catch(function () {})
      .then(function () { ST.inflight = false; schedule(); });
  }

  function run() {
    /* ⛔ 2026-11-16 MC-DASH2 接管总览页后，原生 .disk-panel 被 display:none 隐藏，
       本模块的渲染会打进一个看不见的面板、还白跑一次接口 ⇒ 直接让位。 */
    if (document.documentElement.hasAttribute('data-mcdash2')) return;
    var panel = document.querySelector(PANEL_SEL);
    if (!panel) return;
    if (!ST.data) { needFetch(); return; }
    apply();
    if (Date.now() - ST.ts >= CACHE_MS) needFetch();
  }

  function needsWork() {
    if (document.documentElement.hasAttribute('data-mcdash2')) return false;
    var panel = document.querySelector(PANEL_SEL);
    if (!panel) return false;
    if (!ST.data) return true;
    return hasContent(ST.data) && !panel.querySelector('.mc-disk-host');
  }

  var _last = location.pathname;
  function boot() {
    try {
      run();
      var mo = new MutationObserver(schedule);
      mo.observe(document.body, { childList: true, subtree: true });
      setInterval(function () {
        if (location.pathname !== _last) { _last = location.pathname; schedule(); return; }
        if (needsWork()) schedule();
      }, 1500);
    } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('popstate', schedule);
  var _ps2 = history.pushState;
  if (_ps2) {
    history.pushState = function () { var r = _ps2.apply(this, arguments); setTimeout(schedule, 60); return r; };
  }
})();

/* ══ MC-DEPLOY-GUIDE 部署指南页「入口自适应」提示 ══ */
/* ===MC-DEPLOY-GUIDE 2026-09-24===
 * 现象：原生部署指南页里的平台地址是**编译期写死的字面量**
 *   （线上 chunk DeployGuide-9b8gTQpB.js 头部 `const v="192.168.1.66"`）
 *   ⇒ 从公网入口 http://117.134.9.72:8166 打开，页面照显 192.168.1.66；
 *   而 install-node-exporter.sh 内部 MP_HOST 同为写死 ⇒ 跨网段照抄命令必然失败
 *   （脚本跑完、9100 起来了，但平台永远看不到这台机器）。
 * 方案：**不改原生 DOM 结构**，只在 .guide-tabs 之后插入自建节点，内容全部按
 *   「当前访问入口」location.origin 动态生成：
 *     ① 一眼可见当前用的是内网还是公网入口；
 *     ② 内网 / 路由可达 → /api/install-node-exporter.sh（后端按请求 Host 注入平台地址，自适应）；
 *     ③ 跨网段 / 公网（含**网段重叠**）→ /api/install-agent.sh（推模型才走得通）。
 * 安全：自建节点独立承载，原生节点只在其后插入、不删不改；
 *   data-mc-sig 同值不写，防 MutationObserver 自循环；异常一律静默降级。
 * 样式：注入节点无 data-v-* ⇒ 天然免疫原生 scoped 样式，因此**样式自带**
 *   （全部收窄在 #mcDeployEntry 下，避免反向污染原生页）。
 */
(function () {
  'use strict';

  var PAGE = '/deploy-guide';
  var ROOT_SEL = '.main-area .deploy-guide';
  var ANCHOR_SEL = '.guide-tabs';
  var HOST_ID = 'mcDeployEntry';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  /* ══ TABMERGE（2026-10-10）══════════════════════════════════════════════
   * 需求：原生三个 tab（Python Agent / Node Exporter / SNMP）下方的部署文档
   *   要**整合进 #mcDeployEntry**（格式同现有卡片），且原生「部署指南 + 副标题
   *   + 三个 tab」不再展示。
   * ⛔⛔ 关键事实（实测）：三 tab **共用同一个 `section.guide-section`**，
   *   点 tab 只是替换它的内容 ⇒ CSS 绝无可能让三者并存，**必须克隆渲染结果**。
   * 做法：首访时依次 `.guide-tabs button[i].click()` → 等 Vue 渲染 → 克隆
   *   `section.guide-section.innerHTML` 缓存进 CAP；随后按卡④/⑤/⑥渲染。
   *   克隆体内的编译期硬编码地址（`http://192.168.1.66:8000` 等）在我们**自己的
   *   副本**里就地校正为当前内网入口 —— 原生 DOM 一个字都不动。
   * 降级：CAP 拿不到时静默放弃（原生 section + tab 全部照常显示，绝不留死页）。
   * ⚠ 捕获期间 `_capBusy=true`，run() 直接 return：避免与 Vue 抢改 DOM 造成抖动。
   * ⚠ 还原：捕获完把用户原本停留的 tab 点回去（此时多已隐藏，纯保险）。
   * ══════════════════════════════════════════════════════════════════════ */
  var CAP = null;        // [html0, html1, html2]；null = 尚未捕获
  var _capBusy = false;  // 捕获中
  var _capT0 = 0;        // 进入本页的时间戳（0=不在本页）；超过 CAP_WAIT 就放弃
  var CAP_WAIT = 20000;  // 捕获窗口：原生 section / tab 迟迟不出现则静默降级

  var TAB_META = [
    { n: '4', t: 'Python Agent 方式', b: '推模型 · 完整步骤' },
    { n: '5', t: 'Node Exporter 方式', b: '拉模型 · 完整步骤' },
    { n: '6', t: 'SNMP 方式', b: '交换机 / 路由器 / BMC' }
  ];

  // 克隆体内写死地址 → 当前内网入口（去裸端口 :8000）
  function normAddr(html, lan) {
    var h = String(lan).replace(/^https?:\/\//i, '');
    var hostOnly = h.split('/')[0].split(':')[0];
    return String(html)
      .replace(/https?:\/\/192\.168\.1\.66:8000/g, String(lan))
      .replace(/https?:\/\/192\.168\.1\.66/g, String(lan))
      .replace(/192\.168\.1\.66/g, hostOnly);
  }

  // 摘掉克隆体首个标题（标题由卡片头承担，避免重复）
  function stripLeadHeading(html) {
    var box = document.createElement('div');
    box.innerHTML = String(html || '');
    var hs = box.querySelectorAll('h1,h2,h3,h4,h5,h6');
    if (hs.length) {
      var h = hs[0];
      if ((h.textContent || '').trim().length <= 40 && h.parentNode) h.parentNode.removeChild(h);
    }
    return box.innerHTML;
  }

  function startCapture() {
    var root = document.querySelector(ROOT_SEL);
    if (!root) return;
    var sec = root.querySelector('section.guide-section');
    var btns = root.querySelectorAll('.guide-tabs button');
    if (!sec || !btns.length) return;   // 原生页还没渲染好，交给 1.5s 巡检重试
    _capBusy = true;
    var from = 0;
    for (var k = 0; k < btns.length; k++) if (/active/.test(btns[k].className)) { from = k; break; }
    var out = [], i = 0;
    function next() {
      if (i >= btns.length) {
        _capBusy = false;
        CAP = out;
        try {
          var b0 = root.querySelectorAll('.guide-tabs button')[from];
          if (b0) b0.click();
        } catch (e) {}
        schedule();
        return;
      }
      var b = root.querySelectorAll('.guide-tabs button')[i];
      if (!b) { i++; next(); return; }
      try { b.click(); } catch (e) {}
      setTimeout(function () {
        // ⚠ 每次都要重新 query：Vue 会重建这个 section 节点
        var s = root.querySelector('section.guide-section');
        out[i] = s ? s.innerHTML : '';
        i++;
        next();
      }, 120);
    }
    next();
  }

  // 卡④/⑤/⑥：整合进来的原生文档
  function buildNativeCards() {
    if (!CAP) {
      return '<p class="mdg-sec">平台原生安装文档（三种方式完整步骤）</p>'
        + '<div class="mdg-grid"><div class="mdg-card mdg-card-native">'
        + '<p class="mdg-d">正在读取原生文档…</p></div></div>';
    }
    var o = String(location.origin || '').replace(/\/+$/, '');
    var lan = isPrivate(o) ? o : LAN_ORIGIN;
    var out = '<p class="mdg-sec">平台原生安装文档（已整合 · 地址按当前入口校正）</p><div class="mdg-grid">';
    for (var i = 0; i < CAP.length; i++) {
      var m = TAB_META[i] || { n: '·', t: '方式 ' + (i + 1), b: '' };
      var body = stripLeadHeading(normAddr(CAP[i] || '', lan));
      if (!body) continue;
      out += '<div class="mdg-card mdg-card-native">'
        + '<div class="mdg-card-h"><span class="mdg-num">' + esc(m.n) + '</span>' + esc(m.t)
        + (m.b ? '<span class="mdg-badge">' + esc(m.b) + '</span>' : '') + '</div>'
        + '<div class="mdg-native">' + body + '</div>'
        + '</div>';
    }
    out += '</div>';
    return out;
  }

  // 页面级开关：接管本页后隐藏原生标题；克隆成功后连 tab + section 一起隐藏
  function markRoot(on, ok) {
    var de = document.documentElement;
    if (!de) return;
    if (on) { if (de.getAttribute('data-mc-dg') !== '1') de.setAttribute('data-mc-dg', '1'); }
    else if (de.hasAttribute('data-mc-dg')) de.removeAttribute('data-mc-dg');
    if (ok) { if (de.getAttribute('data-mc-dg-ok') !== '1') de.setAttribute('data-mc-dg-ok', '1'); }
    else if (de.hasAttribute('data-mc-dg-ok')) de.removeAttribute('data-mc-dg-ok');
  }

  // 当前入口是否内网地址（决定「内网/公网入口」标签 + 是否提示内网回流限制）
  // ⚠ 判据必须覆盖三类内网写法：私有 IP 段 / localhost / **无点主机名**（如 ucap-monitor）。
  //   E2E 抓到过两个假阴性：① 私有段末尾多加 (:|/|$) 边界 → 192.168.1.66 判不出来；
  //   ② 只认 IP 段 → ucap-monitor:8165 被误判成公网并弹「内网回流」警告。
  function isPrivate(o) {
    var m = /^https?:\/\/([^\/:]+)/i.exec(o || '');
    if (!m) return false;
    var host = m[1].toLowerCase();
    if (host === 'localhost' || /^127\./.test(host)) return true;
    if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return true;
    if (host.indexOf('.') < 0) return true;   // 无点主机名 ⇒ 内网
    return false;
  }

  // ⚠ 平台有两个入口，两条命令**必须分别用对的入口**，不能都跟着 location.origin 走：
  //   ① 内网入口  192.168.1.66     —— install-node-exporter.sh（拉模型，需目标 9100 可达）
  //   ② 公网入口  117.134.9.72:8166 —— install-agent.sh（推模型，跨网段唯一可行）
  // 原因：脚本会把「**你拉取时用的地址**」写进 agent 的 BACKEND_URL。
  //   跨网段机器若用内网地址拉取 ⇒ agent 往一个它够不到的地址上报 ⇒ 永远采不到数据。
  //   （旧版把两条命令都绑 location.origin：管理员在内网打开页面时，
  //    第 ② 条会显示 192.168.1.66 —— 恰恰是它要解决的那个失败场景。）
  var LAN_ORIGIN = 'http://192.168.1.66';
  var WAN_ORIGIN = 'http://117.134.9.72:8166';

  function buildHTML() {
    var o = String(location.origin || '').replace(/\/+$/, '');
    var priv = isPrivate(o);
    // ① 内网 / 路由可达：优先用当前入口（可能是内网 IP 或内网主机名），否则退回内网常量
    var lan = priv ? o : LAN_ORIGIN;
    // ② 跨网段 / 公网：**恒定用公网入口**
    var wan = WAN_ORIGIN;
    var neCmd = 'curl -sL ' + lan + '/api/install-node-exporter.sh -o /tmp/install_ne.sh\nbash /tmp/install_ne.sh';
    var agFullCmd = 'curl -s ' + wan + '/api/install-full-agent.sh | bash -s <设备ID>';
    var agLiteCmd = 'curl -s ' + wan + '/api/install-agent.sh | bash -s <设备ID>';
    return ''
      + '<div class="mdg-head">'
      +   '<span class="mdg-dot"></span>'
      +   '<span class="mdg-t">当前访问入口</span>'
      +   '<code class="mdg-origin">' + esc(o) + '</code>'
      +   '<span class="mdg-tag ' + (priv ? 'is-lan' : 'is-wan') + '">' + (priv ? '内网入口' : '公网入口') + '</span>'
      + '</div>'
      + '<p class="mdg-lead"><b>怎么选：</b>看机器能不能被平台<b>直连</b> —— '
      +   '能直连（同网段 / 路由可达且网段不重叠）→ 用 <b>node_exporter</b>（平台主动拉）；'
      +   '连不到（跨网段 / 公网 / 两边都是 <code>192.168.1.0/24</code> 重叠）→ 用 <b>完整版 agent</b>（机器主动推）。</p>'
      + '<table class="mdg-cmp">'
      +   '<thead><tr><th>对比</th><th>node_exporter（拉模型）</th><th>完整 agent（推模型）</th></tr></thead>'
      +   '<tbody>'
      +     '<tr><td>数据方向</td><td>平台 → 机器 <code>:9100</code></td><td>机器 → 平台 <code>/api/metrics/report</code></td></tr>'
      +     '<tr><td>网络要求</td><td>IP 可达（同网段，或路由可达且<b>不重叠</b>）</td><td>机器<b>能往外发</b>即可，无需被平台访问</td></tr>'
      +     '<tr><td>跨网段</td><td class="no">❌ 不可行</td><td class="yes">✅ 可行</td></tr>'
      +     '<tr><td>网段重叠</td><td class="no">❌ 无解</td><td class="yes">✅ 可行</td></tr>'
      +     '<tr><td>指标完整度</td><td>齐全（进程 TOP5 受采集器限制）</td><td>齐全（53 字段，含进程 TOP5）</td></tr>'
      +     '<tr><td>适用</td><td><b>本网段首选</b></td><td><b>跨网段必选</b></td></tr>'
      +   '</tbody>'
      + '</table>'
      + '<div class="mdg-grid">'
      +   '<div class="mdg-card">'
      +     '<div class="mdg-card-h"><span class="mdg-num">1</span>本网段 / 路由可达<span class="mdg-badge">推荐 node_exporter</span></div>'
      +     '<p class="mdg-d">平台<b>主动拉取</b> <code>目标IP:9100</code>。零常驻上报、无额外依赖。</p>'
      +     '<pre class="mdg-code"><code>' + esc(neCmd) + '</code></pre>'
      +     '<p class="mdg-note">脚本内的平台地址会按「你拉取时用的地址」自动填入（含端口），<b>无需再改代码</b>。</p>'
      +   '</div>'
      +   '<div class="mdg-card mdg-card-hl">'
      +     '<div class="mdg-card-h"><span class="mdg-num">2</span>跨网段 / 公网 / 网段重叠<span class="mdg-badge is-hl">推荐 完整 agent</span></div>'
      +     '<p class="mdg-d">平台<b>连不到</b>目标机 9100 —— 若两边都用 <code>192.168.1.0/24</code>，内核只发 ARP、不走网关，<b>映射公网也没用</b>。必须由目标机<b>主动上报</b>。</p>'
      +     '<pre class="mdg-code"><code>' + esc(agFullCmd) + '</code></pre>'
      +     '<p class="mdg-note">⛔ <b>只能用公网入口</b> <code>' + esc(wan) + '</code> 拉取：脚本会把「拉取时用的地址」写进 agent 的 <code>BACKEND_URL</code>，用内网地址拉会让跨网段机器<b>上报不到</b>。设备 ID 在「设备管理」添加后获取；上报走 <code>POST /api/metrics/report</code>，在线状态由上报驱动。</p>'
      +   '</div>'
      +   '<div class="mdg-card is-opt">'
      +     '<div class="mdg-card-h"><span class="mdg-num">3</span>可选：只需要 CPU / 内存 / 磁盘百分比</div>'
      +     '<p class="mdg-d">轻量 agent，只上报 <b>8 个指标</b>（3 个百分比 + 网络 + 3 个负载）。</p>'
      +     '<pre class="mdg-code"><code>' + esc(agLiteCmd) + '</code></pre>'
      +     '<p class="mdg-note">⚠ 轻量版<b>不含</b> CPU 核数 / 总内存 / 总容量 / 进程数 / 运行时长 ⇒ 机器详情页「系统状态」那几格会显示 <code>-</code>。想要完整卡片，请用上面的<b>完整版</b>。</p>'
      +   '</div>'
      + '</div>'
      + buildNativeCards()
      + '<p class="mdg-foot">📄 上面三张卡片是<b>平台推荐的接入方式</b>（按当前入口自适应）；再往下是平台<b>原生安装文档</b>的完整步骤（原在这页的三个 tab 里，现已整合，写死的 <code>:8000</code> 裸端口地址也已按当前入口校正）。<b>跨网段安装请一律用上面的公网入口</b>。<br>🧩 <b>完整版 Agent 首次启动</b>会额外把机器的<b>固定属性</b>（CPU 核数 / 内存·磁盘·交换区总容量 / 网卡速率 / 句柄上限）随首次上报传回，详情页「系统状态 / 磁盘与 IO」里的<b>总容量</b>等即使一时拿不到实时数据也有值；<b>换硬件 / 扩盘后</b>在目标机重跑一次本页脚本即可刷新（幂等，只覆盖有值的项）。</p>'
      + (priv ? '' :
          '<p class="mdg-warn">⛔ 目标机若在<b>内网</b>，第 1 步请改用内网入口 <code>' + esc(LAN_ORIGIN) + '/...</code> 拉取脚本 —— 防火墙不支持内网回流，内网机器访问公网入口会不通。</p>');
  }

  function run() {
    if (location.pathname !== PAGE) { _capT0 = 0; markRoot(false, false); return; }
    var root = document.querySelector(ROOT_SEL);
    if (!root) { markRoot(false, false); return; }
    if (!_capT0) _capT0 = Date.now();
    var host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      var anchor = root.querySelector(ANCHOR_SEL);
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(host, anchor.nextSibling);
      else root.appendChild(host);
    }
    markRoot(true, !!CAP);
    if (_capBusy) return;   // 捕获三 tab 期间不抢改 DOM
    var html = buildHTML();
    if (host.getAttribute('data-mc-sig') !== html) {
      host.setAttribute('data-mc-sig', html);
      host.innerHTML = html;
    }
    if (!CAP && !_capBusy && (Date.now() - _capT0) < CAP_WAIT) startCapture();
  }

  function needsWork() {
    if (location.pathname !== PAGE) return false;
    if (!document.querySelector(ROOT_SEL)) return false;
    if (_capBusy) return false;
    if (!document.getElementById(HOST_ID)) return true;
    if (!CAP && (Date.now() - _capT0) < CAP_WAIT) return true;
    return false;
  }

  var _t = null;
  function schedule() {
    if (_t) clearTimeout(_t);
    _t = setTimeout(function () { _t = null; try { run(); } catch (e) {} }, 200);
  }

  var _last = location.pathname;
  function boot() {
    try {
      run();
      var mo = new MutationObserver(schedule);
      mo.observe(document.body, { childList: true, subtree: true });
      setInterval(function () {
        if (location.pathname !== _last) { _last = location.pathname; schedule(); return; }
        if (needsWork()) schedule();
      }, 1500);
    } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('popstate', schedule);
  var _ps = history.pushState;
  if (_ps) {
    history.pushState = function () { var r = _ps.apply(this, arguments); setTimeout(schedule, 60); return r; };
  }
})();

/* ══ MC-MD-STATIC-SPLIT 设备详情「固定属性」卡片 ══ */
/* ===MC-MD-STATIC-SPLIT 2026-10-13 固定属性 vs 实时数据分栏===
 * 背景：详情页「系统状态」把固定属性(CPU核数/内存·磁盘·交换区总容量/网卡速率/句柄上限)
 *       与实时数据(CPU%/内存%/负载/进程数)混在同一片 dt/dd 里平铺，看不出哪些恒定。
 * 方案：读取 GET /api/metrics/latest/:id 新增的 static 分组，在详情页顶部信息区下方
 *       注入一张「固定属性」卡片，带「📌 采集于 xx」快照时间标签；实时数据仍由原生渲染。
 * 载体：.detail-page 顶部（在 .chart-row 之前）插入自建 <section data-mc-static>。
 * 安全：自建节点独立承载，绝不改/删原生节点；data-mc-sig 同值不写防自循环；
 *       接口异常静默降级为不渲染；路由感知巡检 + MutationObserver 自愈。
 */
(function () {
  'use strict';

  var HOST_ID = 'mc-md-static';
  var PAGE_SEL = '.main-area .detail-page';
  var ANCHOR_SEL = '.chart-row';

  var FIELDS = [
    { k: 'cpu_cores', label: 'CPU 核数', unit: '核', fmt: 'int' },
    { k: 'memory_total_gb', label: '内存总容量', unit: 'GB', fmt: 'f2' },
    { k: 'disk_total_gb', label: '磁盘总容量', unit: 'GB', fmt: 'f2' },
    { k: 'swap_total_gb', label: '交换区容量', unit: 'GB', fmt: 'f2' },
    { k: 'net_link_speed', label: '网卡速率', unit: 'Mbps', fmt: 'int' },
    { k: 'file_handles_max', label: '文件句柄上限', unit: '', fmt: 'int' }
  ];

  var ST = { sig: '', data: null };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function authHeaders() {
    var t = '';
    try { t = localStorage.getItem('token') || ''; } catch (e) {}
    return t ? { Authorization: 'Bearer ' + t } : {};
  }
  function pathId() {
    var m = (location.pathname || '').match(/\/monitor\/(\d+)/);
    return m ? parseInt(m[1], 10) : 0;
  }
  function fmtVal(v, mode) {
    if (v == null || v === '' || v === 0) return null;
    var n = Number(v);
    if (!isFinite(n)) return null;
    if (mode === 'int') return String(Math.round(n));
    if (mode === 'f2') return n.toFixed(2).replace(/\.00$/, '');
    return String(n);
  }

  function build(staticData) {
    var cells = [];
    var hasAny = false;
    FIELDS.forEach(function (f) {
      var v = fmtVal(staticData[f.k], f.fmt);
      if (v == null) { cells.push('<div class="mcs-cell mcs-empty"><span class="mcs-k">' + esc(f.label) + '</span><span class="mcs-v">—</span></div>'); return; }
      hasAny = true;
      cells.push('<div class="mcs-cell"><span class="mcs-k">' + esc(f.label) + '</span><span class="mcs-v">' + esc(v) + (f.unit ? '<em class="mcs-u">' + esc(f.unit) + '</em>' : '') + '</span></div>');
    });
    if (!hasAny) return '';
    var ts = staticData.hw_collected_at ? ' · 采集于 ' + esc(staticData.hw_collected_at) : '';
    return '' +
      '<section id="' + HOST_ID + '" class="chart-panel mcs-panel" data-mc-static="1">' +
        '<div class="chart-header"><h4 class="chart-title">📌 固定属性<span class="mcs-ts">' + ts + '</span></h4></div>' +
        '<div class="mcs-grid">' + cells.join('') + '</div>' +
      '</section>';
  }

  function mount() {
    var id = pathId();
    if (!id) return;
    var page = document.querySelector(PAGE_SEL);
    if (!page) return;
    // 已存在 → 幂等，不重渲染
    if (document.getElementById(HOST_ID)) return;

    var anchor = page.querySelector(ANCHOR_SEL);
    if (!anchor) return;

    fetch('/api/metrics/latest/' + id, { headers: authHeaders() })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (j) {
        var sd = (j && j.static) || {};
        var html = build(sd);
        if (!html) return;
        var wrap = document.createElement('div');
        wrap.innerHTML = html;
        var node = wrap.firstChild;
        anchor.parentNode.insertBefore(node, anchor);
      })
      .catch(function () { /* 静默降级 */ });
  }

  function unmount() {
    var h = document.getElementById(HOST_ID);
    if (h && h.parentNode) h.parentNode.removeChild(h);
  }

  var timer = null, confirm = null;
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; mount(); }, 180);
    if (confirm) clearTimeout(confirm);
    confirm = setTimeout(function () { confirm = null; mount(); }, 900);
  }

  var _last2 = location.pathname;
  function boot2() {
    try {
      mount();
      var mo = new MutationObserver(schedule);
      mo.observe(document.body, { childList: true, subtree: true });
      setInterval(function () {
        if (location.pathname !== _last2) { _last2 = location.pathname; schedule(); return; }
        if (pathId() && !document.getElementById(HOST_ID)) schedule();
        if (!pathId() && document.getElementById(HOST_ID)) unmount();
      }, 1500);
    } catch (e) {}
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot2);
  else boot2();
  window.addEventListener('popstate', schedule);
  var _ps3 = history.pushState;
  if (_ps3) {
    history.pushState = function () { var r = _ps3.apply(this, arguments); setTimeout(schedule, 60); return r; };
  }
})();

/* ══ MC-SCREEN-ENTRY 2026-11-11 监控总览 → 全局运行态势大屏 ══
 * 需求：监控中心 → 监控总览页头加「大屏模式」入口，新标签打开
 *       /monitor-screen.html（免登录只读大屏），不影响原生页面任何功能。
 * 实现：原生 Dashboard 的 .dash-header 由 Vue 渲染、时机不定 ⇒ MutationObserver
 *       + 800ms 兜底轮询，幂等插入（id 判断，不重复）。SPA 路由切走后由轮询摘除。
 */
(function () {
  var ID = 'mcScreenEntryBtn';
  function isHome() { return location.pathname === '/' || location.pathname === '/index.html'; }
  function mount() {
    try {
      if (!isHome()) { unmount(); return; }
      var header = document.querySelector('.main-area .dashboard .dash-header');
      if (!header) return;
      /* ⛔ 2026-11-16 MC-DASH2 接管总览页时，原生 .dash-header 被隐藏
         ⇒ 按钮要挂到新页面的标题行，否则「全局态势大屏」入口会凭空消失。 */
      var host = document.querySelector('#mcDash2 .d2-top') || header;
      /* 挂靠点可能比按钮先/后出现（MC-DASH2 是独立模块）⇒ 已存在但挂错宿主时搬过去 */
      var old = document.getElementById(ID);
      if (old) {
        if (old.parentNode !== host) { try { host.appendChild(old); } catch (e) {} }
        return;
      }
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.id = ID;
      btn.className = 'mc-screen-entry';
      btn.title = '在新标签页打开全局运行态势大屏（免登录只读）';
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4M7 12l3-3 3 2 4-4"/></svg><span>全局态势大屏</span>';
      btn.onclick = function () { window.open('/monitor-screen.html', '_blank'); };
      host.appendChild(btn);
    } catch (e) { /* 静默降级：入口失败不影响页面 */ }
  }
  function unmount() {
    var b = document.getElementById(ID);
    if (b && b.parentNode) b.parentNode.removeChild(b);
  }
  function boot() {
    mount();
    var mo = new MutationObserver(function () { mount(); });
    mo.observe(document.body, { childList: true, subtree: true });
    setInterval(function () { if (isHome()) mount(); else unmount(); }, 800);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

/* ══ MC-DASH2 2026-11-16 · V1 监控总览页重设计 v2（结合 V3 设计语言）═══════════
 * 需求：把 V1「监控总览」按 V3 的设计语言重做 —— KPI 条 + 24h 渐变面积趋势图 +
 *       LIVE 事件流 + 卡片顶部高光 + 小字卡头（.eb）。
 *
 * ⛔ 信息完整性铁律：原生总览页共 6 张 stat 卡 + 8 个 panel，一个都不许丢。
 *    stat-grid(6 卡)  → KPI 条
 *    sla-panel        → SLA 卡
 *    disk-panel       → 磁盘容量预测卡
 *    dev-panel        → 设备健康明细
 *    gauge×3(CPU/内存/磁盘) + 设备分组分布 → 下沉到 B 带（首屏下沿，滚动可达）
 *    「实时告警」      → 实时事件流（级别筛选 chip）
 *    「24h 趋势图」    → 新增（原生没有）
 *
 * 接管方式：**不改原生 DOM**，只用 html[data-mcdash2] 把 .main-area 的非 topbar 子节点
 *   display:none，再把 #mcDash2 作为 .main-area 的 flex 子项插入。
 *   ⇒ Vue 重渲染不会丢（CSS 驱动，无内联样式）；原生节点仍在，Vue patch 锚点不受影响。
 *
 * 三重安全阀：
 *   ① 首屏数据全失败 ⇒ 立即 unmount()，原生总览页原样回来（绝不白屏）
 *   ② localStorage['mcDash2']='off' 或 URL ?wd=1 ⇒ 永久走原生（用户可自救）
 *   ③ 每 1s 幂等巡检：路由离开 / root 被清除 / data 属性被抹 ⇒ 自动纠正
 */
(function () {
  var HOST = 'mcDash2';
  var POLL = 15000;
  var ATTR = 'data-mcdash2';

  var _timer = null;        // 轮询数据
  var _heal = null;         // 幂等巡检
  var _inflight = false;
  var _lastOk = 0;
  var _last = null;         // 上一次成功的 {screen,sla,disk}
  var _failAll = 0;
  var _dead = false;
  var _mountedAt = 0;       // 挂载时刻（用于「空壳自愈」判定）

  /* ── 工具 ── */
  function isHome() {
    var p = location.pathname.replace(/\/+$/, '');
    return p === '' || p === '/index.html';
  }
  function isOff() {
    try { if (localStorage.getItem('mcDash2') === 'off') return true; } catch (e) {}
    return /[?&]wd=1(&|$)/.test(location.search || '');
  }
  function token() { try { return localStorage.getItem('token') || ''; } catch (e) { return ''; } }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function pct(v) { return (v == null || isNaN(v)) ? '—' : (Math.round(v * 10) / 10).toFixed(1) + '%'; }
  function col(v, a, b) { return v >= a ? 'var(--d2-bad)' : v >= b ? 'var(--d2-warn)' : 'var(--d2-ok)'; }
  var LVM = { critical: '严重', error: '严重', warning: '警告', warn: '警告', info: '提示', notice: '提示' };
  function lvn(v) { return LVM[String(v || '').toLowerCase()] || '提示'; }
  var LVT = { '严重': 't-bad', '警告': 't-wr', '提示': 't-mu' };
  function tname(k) {
    var M = { node_exporter: 'Linux', snmp: '网络设备', vmware: 'vSphere', pve: 'PVE', physical: '物理机', windows: 'Windows' };
    return M[String(k || '').toLowerCase()] || (k || '其他');
  }
  /* 接口 trend 时间戳是 UTC ISO（带 Z）⇒ 一律转本地显示，否则页面差 8 小时 */
  function hhmm(iso) {
    if (!iso) return '';
    var d = new Date(String(iso).replace(' ', 'T'));
    if (isNaN(d.getTime())) return String(iso).slice(11, 16);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  /* 秒级时间戳：15s 轮询如果只显示到分钟，用户根本看不出是否在刷新 */
  function hhmmss(iso) {
    var d = new Date(String(iso || '').replace(' ', 'T'));
    if (isNaN(d.getTime())) d = new Date();
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
  }
  function mmddhhmm(iso) {
    var d = new Date(String(iso).replace(' ', 'T'));
    if (isNaN(d.getTime())) return String(iso).replace('T', ' ').slice(5, 16);
    return ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) + ' ' + hhmm(iso);
  }
  function splitMsg(a) {
    var m = /^\[([^\]]{1,40})\]\s*/.exec(String(a.message || ''));
    return m ? { dev: m[1], text: String(a.message).slice(m[0].length) }
             : { dev: a.machine_name || '—', text: String(a.message || '') };
  }
  var IC = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/>',
    bell: '<path d="M18 15V10a6 6 0 10-12 0v5l-2 3h16z"/><path d="M10 21h4"/>',
    cpu: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M10 2v3M14 2v3M10 19v3M14 19v3M2 10h3M2 14h3M19 10h3M19 14h3"/>',
    mem: '<rect x="2" y="7" width="20" height="10" rx="2"/><path d="M6 17v3M12 17v3M18 17v3M6 11h4M14 11h4"/>',
    disk: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.6"/><path d="M12 3v5"/>',
    grp: '<path d="M4 20V9M10 20V4M16 20v-7M22 20v-4"/>',
    refresh: '<path d="M21 12a9 9 0 11-3.2-6.9"/><path d="M21 3v5h-5"/>'
  };
  function ic(k, c) {
    return '<span class="ic" style="background:color-mix(in oklch,' + c + ' 14%,transparent);color:' + c + '">' +
      '<svg viewBox="0 0 24 24">' + (IC[k] || IC.grid) + '</svg></span>';
  }

  /* ── 骨架（只渲染一次，后续只更新内容） ── */
  /* 骨架期的 KPI 占位：⚠ 原来 #d2Kpis 是空的（0 高），数据一到整页向下跳 ~84px。
     补 6 个等尺寸占位块，骨架 → 数据的位移为 0。 */
  function kpiSkeleton() {
    var one = '<div class="kpi ph"><span class="p-lb"></span><span class="p-v"></span><span class="p-s"></span></div>';
    var out = '';
    for (var i = 0; i < 6; i++) out += one;
    return out;
  }

  function skeleton() {
    return '' +
      '<div class="d2-top">' +
        '<h1>监控总览</h1>' +
        '<span class="sub">全域机器实时运行状态</span>' +
        '<span class="sep"></span>' +
        '<span class="d2-live" id="d2Live"><i></i><span id="d2Stamp">加载中…</span></span>' +
        '<span class="sp"></span>' +
        '<button class="d2-btn" type="button" id="d2Reload"><svg viewBox="0 0 24 24">' + IC.refresh + '</svg><span>刷新</span></button>' +
      '</div>' +

      '<div class="d2-kpis" id="d2Kpis">' + kpiSkeleton() + '</div>' +

      '<div class="d2-a">' +
        '<section class="card" id="d2Trend">' +
          '<header><span class="eb">24 小时资源趋势</span><div class="legend" id="d2Legend"></div></header>' +
          '<div class="body"><div class="chart" id="d2Chart">' +
            '<div class="yl"></div>' +
            '<div class="plot"><svg id="d2Svg" viewBox="0 0 1000 200" preserveAspectRatio="none"></svg></div>' +
            '<div class="xl" id="d2Xl"></div>' +
            '<div class="cursor" id="d2Cursor"></div>' +
            '<div class="tip" id="d2Tip"></div>' +
          '</div></div>' +
        '</section>' +

        '<section class="card" id="d2Flow">' +
          '<header><span class="eb">实时事件流</span><span class="meta" id="d2FlowMeta"></span>' +
            '<div class="chips" id="d2Chips"></div></header>' +
          '<div class="body"><div class="flow-list" id="d2FlowList"></div></div>' +
        '</section>' +

        '<section class="card" id="d2Health">' +
          '<header><span class="eb">设备健康明细</span><span class="meta" id="d2HealthMeta"></span></header>' +
          '<div class="body"><div class="tbl"><table>' +
            '<thead><tr><th style="width:18%">设备</th><th>IP</th>' +
            '<th class="th-r">CPU</th><th class="th-r">内存</th><th class="th-r">磁盘</th>' +
            '<th class="th-r">负载</th><th class="th-r">状态</th></tr></thead>' +
            '<tbody id="d2HealthBody"></tbody></table></div></div>' +
        '</section>' +

        '<section class="card" id="d2Sla">' +
          '<header><span class="eb">SLA 可用性 · 7 天</span><span class="meta" id="d2SlaTag"></span></header>' +
          '<div class="body">' +
            '<div class="sla-top"><span class="n" id="d2SlaNum">—</span><span class="lb">平均可用率</span></div>' +
            '<div class="sla-kv" id="d2SlaKv"></div>' +
            '<div class="d2-roll" id="d2SlaList"></div>' +
          '</div>' +
        '</section>' +

        '<section class="card" id="d2Disk">' +
          '<header><span class="eb">磁盘容量预测</span><span class="meta" id="d2DiskTag"></span></header>' +
          '<div class="body"><div class="dk-sum" id="d2DiskSum"></div><div class="d2-roll" id="d2DiskList"></div></div>' +
        '</section>' +
      '</div>' +

      '<div class="d2-b">' +
        gaugeCard('d2G1', 'CPU 水位', 60) + gaugeCard('d2G2', '内存水位', 70) + gaugeCard('d2G3', '磁盘水位', 70) +
        '<section class="card" id="d2Grp">' +
          '<header><span class="eb">设备分组分布</span><span class="meta" id="d2GrpMeta"></span></header>' +
          '<div class="body"><div class="grp" id="d2GrpList"></div></div>' +
        '</section>' +
      '</div>';
  }
  function gaugeCard(id, title, mk) {
    return '<section class="card" id="' + id + '">' +
      '<header><span class="eb">' + title + '</span><span class="meta"></span></header>' +
      '<div class="body"><div class="gauge">' +
        '<div class="n"><span class="v">—</span><span class="u">平均</span></div>' +
        '<div class="wl"><i style="width:0%"></i><span class="mk" style="left:' + mk + '%"></span></div>' +
        '<div class="side"></div>' +
      '</div></div></section>';
  }

  /* ── 渲染：KPI 条 ── */
  function paintKpis(D) {
    var S = (D.screen && D.screen.data) || {};
    var ST = S.stats || {}, TR = (S.trend && S.trend.series) || {};
    function avg(arr) { var s = 0, n = 0; (arr || []).forEach(function (p) { if (p && p.value > 0) { s += p.value; n++; } }); return n ? s / n : null; }
    function last(arr) { for (var i = (arr || []).length - 1; i >= 0; i--) { if (arr[i] && arr[i].value > 0) return arr[i].value; } return null; }
    function delta(now, base) {
      if (now == null || base == null || !base) return '\u00a0';
      var d = now - base;
      return (d >= 0 ? '+' : '') + d.toFixed(1) + ' vs 24h 均值';
    }
    var cpuNow = last(TR.cpu_percent), memNow = last(TR.memory_percent), dskNow = last(TR.disk_percent);
    if (cpuNow == null) cpuNow = ST.avg_cpu;
    if (memNow == null) memNow = ST.avg_memory;
    if (dskNow == null) dskNow = ST.avg_disk;
    var total = ST.total_machines || 0, online = ST.online_count || 0;
    var rate = total ? online / total * 100 : 0;
    var rows = [
      { k: 'grid', c: 'var(--d2-acc)', lb: '管理设备', n: total, u: '台', sb: '在线 ' + online + ' · 离线 ' + (total - online), w: 100, bc: 'var(--d2-acc)' },
      { k: 'spark', c: 'var(--d2-ok)', lb: '在线设备', n: online, u: '台', sb: '在线率 ' + rate.toFixed(1) + '%', w: rate, bc: 'var(--d2-ok)' },
      { k: 'cpu', c: 'var(--d2-acc)', lb: 'CPU 使用率', n: cpuNow == null ? '—' : cpuNow.toFixed(1), u: '%', sb: delta(cpuNow, avg(TR.cpu_percent)), w: cpuNow || 0, bc: 'var(--d2-acc)' },
      { k: 'mem', c: 'var(--d2-a2)', lb: '内存使用率', n: memNow == null ? '—' : memNow.toFixed(1), u: '%', sb: delta(memNow, avg(TR.memory_percent)), w: memNow || 0, bc: 'var(--d2-a2)' },
      { k: 'disk', c: 'var(--d2-a3)', lb: '磁盘使用率', n: dskNow == null ? '—' : dskNow.toFixed(1), u: '%', sb: delta(dskNow, avg(TR.disk_percent)), w: dskNow || 0, bc: 'var(--d2-a3)' },
      { k: 'bell', c: 'var(--d2-bad)', lb: '今日告警', n: ST.today_alerts || 0, u: '条', sb: '未处理 ' + (ST.unresolved_alerts || 0) + ' · 涉及 ' + (ST.alert_machines || 0) + ' 台', w: Math.min(100, (ST.alert_machines || 0) / Math.max(1, total) * 200), bc: 'var(--d2-bad)' }
    ];
    $('#d2Kpis').innerHTML = rows.map(function (r) {
      return '<div class="kpi"><div class="lb">' + ic(r.k, r.c) + '<span>' + r.lb + '</span></div>' +
        '<div class="vv"><span class="n">' + r.n + '</span><span class="u">' + r.u + '</span></div>' +
        '<div class="sb">' + (r.sb || '&nbsp;') + '</div>' +
        '<div class="bar"><i style="width:' + Math.max(2, Math.min(100, r.w || 0)) + '%;background:' + r.bc + '"></i></div></div>';
    }).join('');
  }

  /* ── 渲染：24h 趋势图（手写 SVG，零依赖） ── */
  var SER = [
    { key: 'cpu_percent', name: 'CPU', color: 'var(--d2-acc)', id: 'cpu' },
    { key: 'memory_percent', name: '内存', color: 'var(--d2-a2)', id: 'mem' },
    { key: 'disk_percent', name: '磁盘', color: 'var(--d2-a3)', id: 'dsk' }
  ];
  var _trendArr = [];
  function paintTrend(D) {
    var S = (D.screen && D.screen.data) || {};
    var TR = (S.trend && S.trend.series) || {};
    var W = 1000, H = 200;
    _trendArr = TR.cpu_percent || [];
    /* ⛔ 固定 0~100 轴会把 8%~40% 的三条线全压在底部，看不出任何波动
       ⇒ 自适应上限：20/40/60/80/100 里第一个 ≥ 峰值×1.15（四等分都是整数刻度） */
    var peak = 0;
    SER.forEach(function (s) { (TR[s.key] || []).forEach(function (p) { if (p && p.value > 0 && p.value > peak) peak = p.value; }); });
    var CEIL = [20, 40, 60, 80, 100].filter(function (c) { return c >= peak * 1.15; })[0] || 100;
    function yOf(v) { return H - Math.min(CEIL, v) / CEIL * H; }
    function build(series) {
      var d = '', started = false;
      for (var k = 0; k < series.length; k++) {
        var p = series[k];
        if (!p || !(p.value > 0)) continue;           // Influx 有 0 值脏点，跳过并断点续画
        var x = series.length > 1 ? (k / (series.length - 1)) * W : 0;
        d += (started ? ' L' : 'M') + x.toFixed(1) + ' ' + yOf(p.value).toFixed(1);
        started = true;
      }
      return d;
    }
    var g = '';
    var ticksY = [0, 1, 2, 3, 4].map(function (i) { return Math.round(CEIL * i / 4 * 10) / 10; });
    ticksY.forEach(function (v) {
      g += '<line x1="0" y1="' + yOf(v).toFixed(1) + '" x2="' + W + '" y2="' + yOf(v).toFixed(1) + '" ' +
        'stroke="var(--d2-line)" stroke-width="1" vector-effect="non-scaling-stroke" ' +
        'stroke-dasharray="' + (v === 0 ? '0' : '3 4') + '" opacity="' + (v === 0 ? 1 : .7) + '"/>';
    });
    var yl = document.querySelector('#mcDash2 #d2Chart .yl');
    if (yl) yl.innerHTML = ticksY.slice().reverse().map(function (v) { return '<span>' + v + '%</span>'; }).join('');
    SER.forEach(function (s) {
      g += '<defs><linearGradient id="d2g-' + s.id + '" x1="0" y1="0" x2="0" y2="1">' +
        '<stop offset="0%" stop-color="' + s.color + '" stop-opacity=".16"/>' +
        '<stop offset="100%" stop-color="' + s.color + '" stop-opacity="0"/></linearGradient></defs>';
    });
    SER.forEach(function (s) {
      var line = build(TR[s.key] || []);
      if (!line) return;
      g += '<path class="area" d="' + line + ' L ' + W + ' ' + H + ' L 0 ' + H + ' Z" fill="url(#d2g-' + s.id + ')" stroke="none"/>';
      g += '<path d="' + line + '" fill="none" stroke="' + s.color + '" stroke-width="1.8" ' +
        'stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>';
    });
    var svg = $('#d2Svg'); if (svg) svg.innerHTML = g;

    var xl = $('#d2Xl'), ticks = [];
    for (var t = 0; t < 5; t++) {
      var idx = Math.round(t * (_trendArr.length - 1) / 4);
      ticks.push('<span>' + (_trendArr[idx] ? hhmm(_trendArr[idx].time) : '') + '</span>');
    }
    if (xl) xl.innerHTML = ticks.join('');

    var lg = $('#d2Legend');
    if (lg) lg.innerHTML = SER.map(function (s) {
      var a = TR[s.key] || [], v = null;
      for (var i = a.length - 1; i >= 0; i--) { if (a[i] && a[i].value > 0) { v = a[i].value; break; } }
      return '<span class="lg"><i style="background:' + s.color + '"></i>' + s.name +
        '<b>' + (v == null ? '—' : v.toFixed(1) + '%') + '</b></span>';
    }).join('');
    return TR;
  }

  /* ── 渲染：实时事件流 ── */
  var FV = '';
  function paintFlow(D) {
    var S = (D.screen && D.screen.data) || {};
    var AL = S.alerts || [];
    var list = AL.filter(function (a) { return !FV || lvn(a.level) === FV; }).slice(0, 40);
    var meta = $('#d2FlowMeta');
    if (meta) meta.textContent = list.length + ' 条';
    var box = $('#d2FlowList');
    if (!box) return;
    box.innerHTML = list.map(function (a) {
      var lv = lvn(a.level), s = splitMsg(a);
      return '<div class="ev"><span class="tm">' + esc(hhmm(a.created_at)) + '</span>' +
        '<div><div class="ms">' + esc(s.text) + '</div>' +
        '<div class="ft"><span class="tag ' + (LVT[lv] || 't-mu') + '">' + lv + '</span>' +
        '<span class="dv">' + esc(s.dev) + '</span>' +
        '<span class="ty">' + esc(String(a.type || '')) + '</span></div></div></div>';
    }).join('') || '<div class="empty">当前筛选下无事件</div>';
  }

  /* ── 渲染：设备健康明细（离线优先，再按综合负载） ── */
  function paintHealth(D) {
    var S = (D.screen && D.screen.data) || {};
    var MA = S.machines || [];
    function score(m) { var x = m.metrics || {}; return (x.cpu || 0) * .35 + (x.memory || 0) * .35 + (x.disk || 0) * .2 + (x.load || 0) * .1; }
    /* 口径对齐原生：**按综合负载降序**。离线机没有指标 ⇒ score 为 0 ⇒ 自然沉底，
       不要手动「离线优先」提到最前（那会让表头几行全是连字符，看着像坏了）。 */
    var list = MA.slice().sort(function (a, b) {
      var d = score(b) - score(a);
      if (d) return d;
      return (a.online_status === 'online' ? 1 : 0) - (b.online_status === 'online' ? 1 : 0);
    }).slice(0, 10);
    var meta = $('#d2HealthMeta');
    if (meta) meta.textContent = '综合负载 Top ' + list.length + ' / ' + MA.length;
    var body = $('#d2HealthBody');
    if (!body) return;
    body.innerHTML = list.map(function (m) {
      var x = m.metrics || {};
      function cell(v) {
        var c = col(v, 85, 70);
        return '<td class="r"><span class="mtr"><span class="tr"><i style="width:' +
          Math.max(0, Math.min(100, v || 0)) + '%;background:' + c + '"></i></span>' +
          '<b style="color:' + c + '">' + (v == null ? '—' : v.toFixed(1)) + '</b></span></td>';
      }
      var on = m.online_status === 'online';
      return '<tr><td><span class="st" style="background:' + (on ? 'var(--d2-ok)' : 'var(--d2-bad)') + '"></span>' +
        '<span class="nm">' + esc(m.name) + '</span><span class="dt">' + esc(tname(m.device_type)) + '</span></td>' +
        '<td class="mono" style="color:var(--d2-ink4);font-size:11px">' + esc(m.ip || '—') + '</td>' +
        cell(x.cpu) + cell(x.memory) + cell(x.disk) +
        '<td class="r mono" style="color:' + col(x.load, 70, 45) + '">' + (x.load == null ? '—' : x.load + '%') + '</td>' +
        '<td class="r"><span class="tag ' + (on ? (m.health === 'maintenance' ? 't-ac' : 't-ok') : 't-bad') + '">' +
        (on ? (m.health === 'maintenance' ? '维护' : '在线') : '离线') + '</span></td></tr>';
    }).join('') || '<tr><td colspan="7" style="color:var(--d2-ink4)">无设备数据</td></tr>';
  }

  /* ── 渲染：SLA ── */
  function paintSla(D) {
    var S = (D.screen && D.screen.data) || {};
    var ST = S.stats || {};
    var SLA = (D.sla && D.sla.data) || {};
    var s = SLA.summary || {}, n = s.avg_sla;
    var num = $('#d2SlaNum');
    if (num) num.textContent = (n == null ? '—' : n.toFixed(2) + '%');
    var tag = $('#d2SlaTag');
    if (tag) tag.innerHTML = (n == null) ? '' : '<span class="tag ' + (n >= 99 ? 't-ok' : n >= 90 ? 't-wr' : 't-bad') + '">' +
      (n >= 99 ? '达标' : n >= 90 ? '偏低' : '低') + '</span>';
    var kv = $('#d2SlaKv');
    if (kv) kv.innerHTML = [
      ['健康设备', s.healthy_count || 0], ['需关注', s.warning_count || 0],
      ['资源预警', s.early_warnings || 0], ['监控中', ST.monitored_count || 0]
    ].map(function (x) { return '<div class="kv"><div class="l">' + x[0] + '</div><div class="v">' + x[1] + '</div></div>'; }).join('');
    var ms = (SLA.machines || []).slice().sort(function (a, b) { return (a.sla || 0) - (b.sla || 0); }).slice(0, 8);
    var list = $('#d2SlaList');
    if (list) list.innerHTML = ms.map(function (m) {
      var p = Math.max(0, Math.min(100, m.sla || 0));
      var c = p >= 95 ? 'var(--d2-ok)' : p >= 80 ? 'var(--d2-warn)' : 'var(--d2-bad)';
      return '<div class="sla-row"><span class="nm">' + esc(m.name) + '</span>' +
        '<span class="vv" style="color:' + c + '">' + p.toFixed(2) + '%</span>' +
        '<span class="tr"><i style="width:' + p + '%;background:' + c + '"></i></span></div>';
    }).join('') || '<div class="empty">无 SLA 数据</div>';
  }

  /* ── 渲染：磁盘容量预测 ── */
  function paintDisk(D) {
    var DISK = (D.disk && D.disk.data) || {};
    var s = DISK.summary || {};
    var ps = (DISK.predictions || []).slice().sort(function (a, b) {
      return (a.days_until_full == null ? 1e9 : a.days_until_full) - (b.days_until_full == null ? 1e9 : b.days_until_full);
    });
    /* ⛔ 后端 6 档 status 必须用满：critical/warning/notice 都要算「需关注」
       只筛 warning 会静默吞掉 notice 档（历史上正是这样漏掉了唯一需人工关注的机器） */
    var bad = (s.critical || 0) + (s.warnings || 0) + (s.warnings == null && s.warning ? s.warning : 0);
    var att = (s.attention != null) ? s.attention : (bad + (s.notices || 0));
    var tag = $('#d2DiskTag');
    if (tag) tag.textContent = '需关注 ' + att + ' / 共 ' + (s.total || ps.length) + ' 台';
    var sum = $('#d2DiskSum');
    if (sum) sum.innerHTML =
      '<span class="tag ' + (bad ? 't-bad' : 't-mu') + '">预警 ' + bad + '</span>' +
      '<span class="tag t-ac">关注 ' + att + '</span>' +
      '<span class="tag t-mu">数据不足 ' + (s.insufficient || 0) + '</span>' +
      '<span class="dk-note">按剩余天数排序</span>';
    var risky = ps.filter(function (m) { return m.days_until_full != null; }).slice(0, 6);
    if (!risky.length) risky = ps.slice(0, 6);
    var list = $('#d2DiskList');
    if (list) list.innerHTML = risky.map(function (m) {
      var p = Math.min(100, m.current_disk_pct || 0);
      var c = p >= 85 ? 'var(--d2-bad)' : p >= 70 ? 'var(--d2-warn)' : 'var(--d2-a3)';
      var d = m.days_until_full;
      return '<div class="dk-row"><span class="nm">' + esc(m.machine_name) + '</span>' +
        '<span class="dd">' + (d == null ? '—' : Math.round(d) + ' 天') + '</span>' +
        '<span class="vv" style="color:' + c + '">' + p.toFixed(1) + '%</span>' +
        '<span class="tr"><i style="width:' + p + '%;background:' + c + '"></i></span></div>';
    }).join('') || '<div class="empty">暂无磁盘预测数据</div>';
  }

  /* ── 渲染：B 带三仪表 + 分组分布 ── */
  function paintGauges(D) {
    var S = (D.screen && D.screen.data) || {};
    var ST = S.stats || {}, TR = (S.trend && S.trend.series) || {};
    function setGauge(id, v, color, rows) {
      var card = document.getElementById(id);
      if (!card) return;
      var bar = card.querySelector('.wl i'), val = card.querySelector('.v'), side = card.querySelector('.side');
      var p = Math.max(0, Math.min(100, v || 0));
      if (bar) { bar.style.width = p + '%'; bar.style.background = color; }
      if (val) { val.textContent = (v == null ? '—' : p.toFixed(1) + '%'); val.style.color = color; }
      if (side) side.innerHTML = rows.map(function (r) {
        return '<span class="r">' + r[0] + '<b>' + r[1] + '</b></span>';
      }).join('');
    }
    function peakOf(k) { var m = 0; (TR[k] || []).forEach(function (p) { if (p && p.value > m) m = p.value; }); return m; }
    function avgOf(k) { var s = 0, n = 0; (TR[k] || []).forEach(function (p) { if (p && p.value > 0) { s += p.value; n++; } }); return n ? s / n : null; }
    var MA = S.machines || [];
    function over(k, lim) { return MA.filter(function (m) { return (m.metrics || {})[k] >= lim; }).length; }
    setGauge('d2G1', ST.avg_cpu, col(ST.avg_cpu, 80, 60), [
      ['24h 峰值', peakOf('cpu_percent').toFixed(1) + '%'],
      ['24h 均值', (avgOf('cpu_percent') || 0).toFixed(1) + '%'],
      ['≥ 60% 台数', over('cpu', 60) + ' 台']
    ]);
    setGauge('d2G2', ST.avg_memory, col(ST.avg_memory, 85, 70), [
      ['24h 峰值', peakOf('memory_percent').toFixed(1) + '%'],
      ['24h 均值', (avgOf('memory_percent') || 0).toFixed(1) + '%'],
      ['≥ 70% 台数', over('memory', 70) + ' 台']
    ]);
    setGauge('d2G3', ST.avg_disk, col(ST.avg_disk, 85, 70), [
      ['24h 峰值', peakOf('disk_percent').toFixed(1) + '%'],
      ['24h 均值', (avgOf('disk_percent') || 0).toFixed(1) + '%'],
      ['≥ 70% 台数', over('disk', 70) + ' 台']
    ]);

    /* 设备分组分布：按 group_name 聚合在线/离线（数据源即 screen.machines，无需额外接口） */
    var map = {}, order = [];
    MA.forEach(function (m) {
      var g = (m.group_name || '').trim() || '未分组';
      if (!map[g]) { map[g] = { g: g, on: 0, off: 0 }; order.push(g); }
      if (m.online_status === 'online') map[g].on++; else map[g].off++;
    });
    var gs = order.map(function (g) { return map[g]; })
      .sort(function (a, b) { return (b.on + b.off) - (a.on + a.off); }).slice(0, 6);
    var meta = $('#d2GrpMeta');
    if (meta) meta.textContent = 'Top ' + gs.length + ' / ' + order.length + ' 组';
    var gl = $('#d2GrpList');
    if (gl) gl.innerHTML = gs.map(function (x) {
      var tot = x.on + x.off || 1;
      return '<div class="grp-row"><span class="nm">' + esc(x.g) + '</span>' +
        '<span class="vv">' + x.on + '/' + tot + '</span>' +
        '<span class="tr">' +
          '<i style="width:' + (x.on / tot * 100) + '%;background:var(--d2-ok)"></i>' +
          '<i style="width:' + (x.off / tot * 100) + '%;background:var(--d2-bad)"></i>' +
        '</span></div>';
    }).join('') || '<div class="empty">无分组数据</div>';
  }

  /* ── 统一渲染入口 ── */
  function paint(D) {
    if (!D || _dead) return;
    try {
      paintKpis(D); paintTrend(D); paintFlow(D); paintHealth(D); paintSla(D); paintDisk(D); paintGauges(D);
      bindChartHover();
    } catch (e) { /* 单块渲染失败不影响其它块 */ }
  }

  /* ── 趋势图 hover（委托到 chart 容器，Vue 重渲染也不丢） ── */
  var _hoverBound = false;
  function bindChartHover() {
    if (_hoverBound) return;
    var wrap = document.getElementById('d2Chart');
    if (!wrap) return;
    _hoverBound = true;
    var plot = wrap.querySelector('.plot');
    var cursor = wrap.querySelector('#d2Cursor'), tip = wrap.querySelector('#d2Tip');
    wrap.addEventListener('mousemove', function (e) {
      if (!_trendArr.length || !plot) return;
      var r = plot.getBoundingClientRect();
      var f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
      var i = Math.round(f * (_trendArr.length - 1));
      cursor.style.left = (28 + f * r.width) + 'px';
      cursor.style.opacity = '1';
      var cur = _last && _last.screen && _last.screen.data && _last.screen.data.trend ? _last.screen.data.trend.series : {};
      var rows = SER.map(function (s) {
        var a = cur[s.key] || [], v = a[i] ? a[i].value : null;
        return '<div class="r"><i style="background:' + s.color + '"></i>' + s.name +
          '<b>' + (v == null || v <= 0 ? '—' : v.toFixed(1) + '%') + '</b></div>';
      }).join('');
      tip.innerHTML = '<div class="tm">' + (_trendArr[i] ? mmddhhmm(_trendArr[i].time) : '') + '</div>' + rows;
      tip.style.opacity = '1';
      var tw = tip.offsetWidth;
      tip.style.left = Math.min(wrap.clientWidth - tw / 2 - 4, Math.max(tw / 2 + 4, 28 + f * r.width)) + 'px';
      tip.style.top = Math.max(2, (e.clientY - wrap.getBoundingClientRect().top) - 8) + 'px';
    });
    wrap.addEventListener('mouseleave', function () {
      cursor.style.opacity = '0'; tip.style.opacity = '0';
    });
  }

  /* ── DOM 小工具 ── */
  function $(sel) { try { return document.querySelector('#mcDash2 ' + sel); } catch (e) { return null; } }

  /* ── 取数 ── */
  function getJSON(url, needAuth) {
    var opt = { cache: 'no-store' };
    if (needAuth) {
      var t = token();
      opt.headers = t ? { Authorization: 'Bearer ' + t } : {};
    }
    return fetch(url, opt).then(function (r) {
      if (!r.ok) throw new Error(url + ' ' + r.status);
      return r.json();
    });
  }
  function load(forcePaint) {
    if (_inflight || _dead) return;
    _inflight = true;
    var jobs = [
      getJSON('/api/metrics/public/screen', false),
      getJSON('/api/advanced/sla', true).catch(function () { return null; }),
      getJSON('/api/advanced/disk-predictions', true).catch(function () { return null; })
    ];
    Promise.all(jobs).then(function (res) {
      _inflight = false;
      if (_dead) return;
      if (!res[0]) throw new Error('screen empty');
      _last = { screen: res[0], sla: res[1], disk: res[2] };
      _lastOk = Date.now(); _failAll = 0;
      var live = $('#d2Live'), stamp = $('#d2Stamp');
      if (live) live.className = 'd2-live';
      if (stamp) stamp.textContent = '刷新于 ' + hhmmss(new Date().toISOString()) + ' · 每 15s';
      paint(_last);
    }).catch(function () {
      _inflight = false;
      if (_dead) return;
      _failAll++;
      if (!_last) {                       // 首屏就连不上 ⇒ 立刻把原生总览还回去，绝不白屏
        if (_failAll >= 2) unmount(true);
        return;
      }
      /* 已有数据：保留上次内容，只把状态灯变黄/红，绝不把页面清空 */
      var live = $('#d2Live'), stamp = $('#d2Stamp');
      if (live) live.className = 'd2-live ' + (_failAll >= 3 ? 'err' : 'stale');
      if (stamp) stamp.textContent = '数据停留在 ' + hhmmss(new Date(_lastOk).toISOString()) + '（重试中）';
    });
  }

  /* ── 挂载 / 卸载 ── */
  function mount() {
    if (document.getElementById(HOST)) return;
    var main = document.querySelector('.main-area');
    if (!main) return;
    var root = document.createElement('div');
    root.id = HOST;
    root.innerHTML = skeleton();
    main.appendChild(root);
    document.documentElement.setAttribute(ATTR, '1');
    _dead = false;
    _mountedAt = Date.now();
    try {
      var rb = document.getElementById('d2Reload');
      if (rb) rb.addEventListener('click', function () {
        var st = document.getElementById('d2Stamp');
        if (st) st.textContent = '刷新中…';
        load(true);
      });
      var chips = document.getElementById('d2Chips');
      if (chips) {
        chips.innerHTML = ['', '严重', '警告'].map(function (l) {
          return '<button class="chip' + (FV === l ? ' on' : '') + '" type="button" data-lv="' + l + '">' + (l || '全部') + '</button>';
        }).join('');
        chips.addEventListener('click', function (e) {
          var t = e.target.closest('[data-lv]'); if (!t) return;
          FV = t.getAttribute('data-lv');
          [].forEach.call(this.children, function (x) { x.classList.toggle('on', x.getAttribute('data-lv') === FV); });
          if (_last) paintFlow(_last);
        });
      }
    } catch (e) {}
    load(false);
    if (_timer) clearInterval(_timer);
    _timer = setInterval(function () { load(false); }, POLL);
  }
  function unmount(failed) {
    _dead = true;
    if (_timer) { clearInterval(_timer); _timer = null; }
    var root = document.getElementById(HOST);
    if (root && root.parentNode) root.parentNode.removeChild(root);
    document.documentElement.removeAttribute(ATTR);
    _hoverBound = false;
    if (failed) {
      try { sessionStorage.setItem('mcDash2Fail', '1'); } catch (e) {}   // 本次会话不再尝试接管
    }
  }

  /* ── 是否该接管（纯判定，无副作用） ──
     ⛔⛔ 必须判 token：未登录/登录过期时 pathname 仍是 '/'，而登录页**也用 .main-area**
     （实测密码框在 .main-area > .content 里）。提前挂 data-mcdash2 会把登录表单一起藏掉。 */
  function wantTakeover() {
    if (!isHome() || isOff()) return false;
    if (!token()) return false;
    try { if (sessionStorage.getItem('mcDash2Fail') === '1') return false; } catch (e) {}
    return true;
  }
  /* ⛔ 尽早藏原生页：mc-custom.js 是普通脚本、排在 Vue 的 type=module 之前执行，
     这一句跑完时 Vue 连 #app 都还没渲染 ⇒ 原生总览从第一帧起就被 CSS 藏掉，不再闪现。
     （改前实测：原生老总览每次刷新可见 270~677ms，然后才被接管。） */
  function arm() {
    if (!wantTakeover()) return;
    if (!document.documentElement.hasAttribute(ATTR)) document.documentElement.setAttribute(ATTR, '1');
  }

  /* 外壳一出现就挂骨架。原来靠 1s 巡检等 `.main-area .dashboard`，
     等于把「等原生页渲染完」+「最多 1 秒」都算进了空窗。 */
  var _mo = null, _moPend = false;
  function observe() {
    if (_mo || !window.MutationObserver) return;
    _mo = new MutationObserver(function () {
      if (_moPend) return;
      _moPend = true;
      requestAnimationFrame(function () { _moPend = false; tick(); });
    });
    try { _mo.observe(document.documentElement, { childList: true, subtree: true }); }
    catch (e) { _mo = null; }
  }
  function unobserve() { if (_mo) { try { _mo.disconnect(); } catch (e) {} _mo = null; } }

  /* ── 幂等巡检（1s）：路由 / 开关 / 锚点自愈 ── */
  function tick() {
    if (!wantTakeover()) {
      unobserve();
      if (document.getElementById(HOST)) unmount(false);
      /* 已 arm 但还没挂上就切走了 ⇒ 必须把开关摘掉，否则原生页被永久藏住 */
      if (document.documentElement.hasAttribute(ATTR)) document.documentElement.removeAttribute(ATTR);
      return;
    }
    arm();
    /* ⛔ 只要外壳在就挂，不再等原生 .dashboard —— 那一等就是 0.3~0.7s 的旧页面闪现 */
    if (!document.querySelector('.main-area')) { observe(); return; }
    if (!document.getElementById(HOST)) { mount(); return; }
    unobserve();
    /* ⛔ 空壳自愈：骨架在、但 20s 还没渲染出任何 KPI（脚本报错 / 接口长期打不通）
       ⇒ 立刻把原生总览还回去。宁可用户看到旧页面，也不能让他盯着一片空白。
       （2026-11-16 实踩：一次 hhmmss 未定义的 ReferenceError 让页面只剩空骨架。） */
    if (!_last && _mountedAt && Date.now() - _mountedAt > 20000
        && document.querySelectorAll('#mcDash2 .kpi').length === 0) {
      try { console.warn('[MC-DASH2] 20s 内未渲染出 KPI，自动回退原生总览'); } catch (e) {}
      unmount(true);
    }
  }

  function boot() {
    arm();
    tick();
    _heal = setInterval(tick, 1000);
    observe();
    window.addEventListener('popstate', function () { arm(); requestAnimationFrame(tick); setTimeout(tick, 60); });
    var ps = history.pushState;
    if (ps) {
      history.pushState = function () {
        var r = ps.apply(this, arguments);
        /* 回总览这一跳：先藏（同步）再挂（下一帧），避免 SPA 内部导航也闪一下原生页 */
        if (isHome() && !isOff()) arm();
        requestAnimationFrame(tick);
        setTimeout(tick, 60);
        return r;
      };
    }
  }

  /* ⛔ 同步执行（不等 DOMContentLoaded）：本脚本先于 Vue 模块跑完，此刻上开关才来得及 */
  arm();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  /* 供 E2E / 排障使用 */
  window.__MC_DASH2__ = { mount: mount, unmount: unmount, load: load, state: function () { return { mounted: !!document.getElementById(HOST), lastOk: _lastOk, fails: _failAll }; } };
})();
