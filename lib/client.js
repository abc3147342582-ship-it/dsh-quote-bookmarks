/* dsh-quote-bookmarks — 浏览器半区（手写加载器 bundle，无构建步骤）。
 *
 * 三块功能：
 *   1. 划选浮条：在对话里选中一段话，选区上方浮出「书签」按钮，点一下就收藏。
 *   2. 书签入口：挂在 conversation.input.right 槽位，点开列出当前会话的全部书签。
 *   3. 点击跳回：按 [data-chat-anchor-key] 精确锚定那一行并滚过去，
 *      再用 CSS Custom Highlight 把当初选中的那段原文高亮几秒。
 *
 * 数据落盘由宿主半区（lib/index.js）负责，浏览器只走同源 /dsh-quote-bookmarks/*。
 */
window.__ModuleLoader__.load({
  id: 'dsh-quote-bookmarks',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    var React = require('react')
    var h = React.createElement

    var NAME = 'dsh-quote-bookmarks'
    var API = '/dsh-quote-bookmarks'
    var ROW_SELECTOR = '[data-chat-anchor-key]'
    var SCROLL_SELECTOR = '[data-conversation-scroll]'
    var HIGHLIGHT_NAME = 'dsh-qbm-jump'

    /** apply 时记下的插件 ctx：跳转时要用 ctx.sessions.binding(...).session.loadThrough。 */
    var pluginCtx = null

    // ── 模块级状态：跨 React 树与 DOM 浮条共享 ───────────────────────────
    var listeners = new Set()
    var version = 0
    var currentSessionId

    var store = {
      subscribe: function (fn) {
        listeners.add(fn)
        return function () {
          listeners.delete(fn)
        }
      },
      getVersion: function () {
        return version
      },
      bump: function () {
        version += 1
        listeners.forEach(function (fn) {
          try {
            fn()
          } catch (error) {
            /* 单个订阅者出错不影响其他 */
          }
        })
      },
      getSessionId: function () {
        return currentSessionId
      },
      setSessionId: function (id) {
        if (id === currentSessionId) return
        currentSessionId = id
        version += 1
        listeners.forEach(function (fn) {
          try {
            fn()
          } catch (error) {
            /* 忽略 */
          }
        })
      }
    }

    /** sessionId -> { at, list }；写操作后整体失效。 */    var cache = new Map()
    // ── 自诊断：出问题时在页面左下角留一条可见的红条，而不是只写 console ──
    var slotMounted = false

    function showDiagnostic(message) {
      try {
        var id = 'dsh-qbm-diag'
        var el = document.getElementById(id)
        if (el === null) {
          el = document.createElement('div')
          el.id = id
          el.style.cssText =
            'position:fixed;left:12px;bottom:12px;z-index:2147483001;max-width:420px;' +
            'padding:8px 12px;border-radius:8px;background:#dc2626;color:#fff;' +
            'font:12px/1.6 system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.3);' +
            'white-space:pre-wrap;cursor:pointer'
          el.addEventListener('click', function () {
            el.remove()
          })
          document.body.appendChild(el)
        }
        el.textContent = '引文书签：' + message + '（点一下可以关掉）'
      } catch {
        /* 诊断本身失败就算了 */
      }
    }

    /** 缓存按「视图 + 会话」分槽：本会话一个，全部一个。 */
    function cacheKeyOf(scope, sessionId) {
      return scope === 'session' ? 'session:' + String(sessionId || '') : 'all'
    }
    var CACHE_TTL_MS = 15000

    function invalidate() {
      cache.clear()
    }

    async function requestJson(path, init) {
      var response = await fetch(
        API + path,
        Object.assign({ credentials: 'same-origin' }, init || {})
      )
      var text = await response.text()
      var data
      try {
        data = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new Error('接口返回了非 JSON 内容（HTTP ' + response.status + '）')
      }
      if (!response.ok || data.ok === false) {
        throw new Error(data.error || 'HTTP ' + response.status)
      }
      return data
    }

    async function fetchBookmarks(scope, sessionId, force) {
      var key = cacheKeyOf(scope, sessionId)
      if (!force) {
        var hit = cache.get(key)
        if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) return hit.list
      }
      // scope=session 时只取本会话；scope=all 时不带 sessionId 参数，取全部会话。
      var path =
        scope === 'session' && sessionId !== undefined && sessionId !== ''
          ? '/list?sessionId=' + encodeURIComponent(sessionId)
          : '/list'
      var data = await requestJson(path)
      var list = data.bookmarks || []
      cache.set(key, { at: Date.now(), list: list })
      return list
    }

    async function addBookmark(payload) {
      var data = await requestJson('/add', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      })
      invalidate()
      store.bump()
      return data.bookmark
    }

    async function removeBookmark(file) {
      await requestJson('/remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file: file })
      })
      invalidate()
      store.bump()
    }

    // ── 高亮：把一段文本在某个 DOM 行里点亮 ──────────────────────────────
    function textOffsetOf(root) {
      // 收集行内文本节点及其在整行纯文本中的区间
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      var nodes = []
      var joined = ''
      var node = walker.nextNode()
      while (node !== null) {
        var value = node.nodeValue || ''
        if (value !== '') {
          nodes.push({ node: node, start: joined.length, end: joined.length + value.length })
          joined += value
        }
        node = walker.nextNode()
      }
      return { nodes: nodes, text: joined }
    }

    function rangeOfQuote(root, quote) {
      var found = textOffsetOf(root)
      if (found.text === '' || !quote) return null
      var index = found.text.indexOf(quote)
      if (index < 0) {
        // 退化匹配：去掉所有空白再找一次（软换行、markdown 渲染差异时常有偏差）
        var squash = function (value) {
          return value.replace(/\s+/g, '')
        }
        var squashQuote = squash(quote)
        if (squashQuote === '') return null
        var squashText = squash(found.text)
        var squashIndex = squashText.indexOf(squashQuote)
        if (squashIndex < 0) return null
        // 把去空白后的下标映射回原文下标
        var raw = 0
        var seen = 0
        while (raw < found.text.length) {
          if (seen === squashIndex) break
          if (!/\s/.test(found.text[raw])) seen += 1
          raw += 1
        }
        index = raw
        var tail = 0
        var cursor = raw
        while (cursor < found.text.length && tail < squashQuote.length) {
          if (!/\s/.test(found.text[cursor])) tail += 1
          cursor += 1
        }
        quote = found.text.slice(index, cursor)
      }
      var end = index + quote.length
      var startNode = null
      var startOffset = 0
      var endNode = null
      var endOffset = 0
      for (var i = 0; i < found.nodes.length; i++) {
        var entry = found.nodes[i]
        if (startNode === null && index >= entry.start && index < entry.end) {
          startNode = entry.node
          startOffset = index - entry.start
        }
        if (endNode === null && end > entry.start && end <= entry.end) {
          endNode = entry.node
          endOffset = end - entry.start
        }
      }
      if (startNode === null || endNode === null) return null
      try {
        var range = document.createRange()
        range.setStart(startNode, startOffset)
        range.setEnd(endNode, endOffset)
        return range
      } catch {
        return null
      }
    }

    function supportsHighlight() {
      return (
        typeof CSS !== 'undefined' &&
        CSS !== null &&
        CSS.highlights !== undefined &&
        typeof Highlight !== 'undefined'
      )
    }

    var highlightTimer
    function highlightRange(range, row, durationMs) {
      if (range !== null && supportsHighlight()) {
        try {
          CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(range))
          clearTimeout(highlightTimer)
          highlightTimer = setTimeout(function () {
            CSS.highlights.delete(HIGHLIGHT_NAME)
          }, durationMs)
          return
        } catch {
          /* 落到整行闪烁 */
        }
      }
      if (row !== null) flashRow(row, durationMs)
    }

    function flashRow(row, durationMs) {
      row.classList.add('dsh-qbm-flash')
      setTimeout(function () {
        row.classList.remove('dsh-qbm-flash')
      }, durationMs)
    }

    // ── 跳转：按 anchorKey 找到行，滚过去，高亮原文 ─────────────────────
    function findRowByAnchor(anchorKey) {
      if (!anchorKey) return null
      var rows = document.querySelectorAll(ROW_SELECTOR + ':not([hidden])')
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].dataset.chatAnchorKey === anchorKey) return rows[i]
      }
      return null
    }

    function revealRow(row, range, durationMs) {
      var scrollport = document.querySelector(SCROLL_SELECTOR)
      if (scrollport !== null) {
        var top =
          row.getBoundingClientRect().top -
          scrollport.getBoundingClientRect().top +
          scrollport.scrollTop -
          16
        scrollport.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
      } else {
        row.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
      highlightRange(range, row, durationMs)
    }

    function sleep(ms) {
      return new Promise(function (resolve) {
        setTimeout(resolve, ms)
      })
    }

    /** anchorKey 的第一段是轮次号（如 "14:assistant-step74:1" → 14）。 */
    function turnOfBookmark(bookmark) {
      var match = /^(\d+):/.exec(String(bookmark.anchorKey || ''))
      return match === null ? null : Number(match[1])
    }

    /** 从 turnOutline 投影里查出某一轮的 seq（未加载的轮次也能查到）。 */
    function seqOfTurn(outline, turn) {
      if (!Array.isArray(outline) || turn === null) return null
      for (var i = 0; i < outline.length; i++) {
        var entry = outline[i]
        if (entry && Number(entry.turn) === turn && typeof entry.seq === 'number') return entry.seq
      }
      return null
    }

    /** 调 chat 自己的按 seq 加载入口，把目标轮次一次性拉进已加载窗口。 */
    async function loadThroughTurn(sessionId, bookmark, outline) {
      var seq = seqOfTurn(outline, turnOfBookmark(bookmark))
      if (seq === null || sessionId === undefined || sessionId === null || sessionId === '') {
        return false
      }
      var ctx = pluginCtx
      if (
        ctx === null ||
        ctx === undefined ||
        ctx.sessions === undefined ||
        ctx.sessions === null ||
        typeof ctx.sessions.binding !== 'function'
      ) {
        return false
      }
      var binding = ctx.sessions.binding(sessionId)
      var session =
        binding !== undefined && binding !== null ? binding.session : undefined
      if (session === undefined || session === null || typeof session.loadThrough !== 'function') {
        return false
      }
      try {
        await session.loadThrough(seq)
        return true
      } catch {
        return false
      }
    }

    async function waitForRow(anchorKey, timeoutMs) {
      var deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        var row = findRowByAnchor(anchorKey)
        if (row !== null) return row
        await sleep(80)
      }
      return findRowByAnchor(anchorKey)
    }

    /**
     * 跳回一条书签。
     * 1) 行已渲染 → 直接滚过去并高亮；
     * 2) 行太早、还在历史窗口外 → 用 turnOutline 查 seq，调 session.loadThrough(seq)
     *    一次性让 chat 加载到位，再等行渲染出来；
     * 3) 都不行 → 退回向上分段滚动（有界），仍失败报 not-found。
     *
     * @returns {Promise<'ok' | 'not-found' | 'not-rendered'>}
     */
    async function jumpToBookmark(bookmark, sessionId, outline) {
      var row = findRowByAnchor(bookmark.anchorKey)
      if (row === null) {
        var loadedThrough = await loadThroughTurn(sessionId, bookmark, outline)
        if (loadedThrough) row = await waitForRow(bookmark.anchorKey, 4000)
      }
      if (row !== null) {
        revealRow(row, rangeOfQuote(row, bookmark.quote), 5000)
        return 'ok'
      }
      var scrollport = document.querySelector(SCROLL_SELECTOR)
      if (scrollport === null) return 'not-rendered'
      // 降级：分段向上滚动触发渲染，有界尝试。
      for (var attempt = 0; attempt < 40; attempt++) {
        var before = scrollport.scrollTop
        scrollport.scrollTop = Math.max(0, before - 1800)
        await sleep(110)
        var found = findRowByAnchor(bookmark.anchorKey)
        if (found !== null) {
          revealRow(found, rangeOfQuote(found, bookmark.quote), 5000)
          return 'ok'
        }
        if (scrollport.scrollTop === 0 && before === 0) break
      }
      // 最后再试一次 loadThrough（outline 可能刚刚才补齐）
      var retried = await loadThroughTurn(sessionId, bookmark, outline)
      if (retried) {
        var lateRow = await waitForRow(bookmark.anchorKey, 3000)
        if (lateRow !== null) {
          revealRow(lateRow, rangeOfQuote(lateRow, bookmark.quote), 5000)
          return 'ok'
        }
      }
      return 'not-found'
    }

    // ── 划选浮条 ─────────────────────────────────────────────────────────
    function installSelectionBar(ctx) {
      var stale = document.querySelector('.dsh-qbm-bar')
      if (stale !== null) stale.remove()

      var bar = document.createElement('div')
      bar.className = 'dsh-qbm-bar'
      bar.setAttribute('data-plugin', NAME)
      var button = document.createElement('button')
      button.type = 'button'
      button.className = 'dsh-qbm-bar-btn'
      button.title = '收藏选中的这段文字'
      var iconSpan = document.createElement('span')
      iconSpan.className = 'dsh-qbm-bar-ico'
      iconSpan.textContent = '🔖'
      var labelSpan = document.createElement('span')
      labelSpan.textContent = '书签'
      button.appendChild(iconSpan)
      button.appendChild(labelSpan)
      bar.appendChild(button)
      document.body.appendChild(bar)

      var pending = null
      var settleTimer

      function hide() {
        bar.classList.remove('dsh-qbm-bar-visible')
        pending = null
      }

      function show(target) {
        pending = target
        var rect = target.rect
        var top = rect.top - 42
        if (top < 8) top = rect.bottom + 10
        var left = rect.left + rect.width / 2
        bar.style.top = Math.max(8, top) + 'px'
        bar.style.left = Math.max(12, left) + 'px'
        bar.classList.add('dsh-qbm-bar-visible')
        labelSpan.textContent = '书签'
        button.disabled = false
      }

      function readSelection() {
        var selection = window.getSelection()
        if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null
        var quote = String(selection.toString() || '').trim()
        if (quote === '') return null
        var range = selection.getRangeAt(0)
        var container = range.commonAncestorContainer
        var element = container.nodeType === 1 ? container : container.parentElement
        if (element === null) return null
        var row = element.closest(ROW_SELECTOR)
        if (row === null) return null
        var rowText = row.textContent || ''
        var index = rowText.indexOf(quote)
        return {
          quote: quote,
          anchorKey: row.dataset.chatAnchorKey || '',
          prefix: index >= 0 ? rowText.slice(Math.max(0, index - 60), index) : '',
          suffix: index >= 0 ? rowText.slice(index + quote.length, index + quote.length + 60) : '',
          range: range,
          rect: range.getBoundingClientRect(),
          row: row
        }
      }

      function onMouseUp() {
        clearTimeout(settleTimer)
        // 延后一帧，等浏览器把选区定下来
        settleTimer = setTimeout(function () {
          var target = readSelection()
          if (target === null) hide()
          else show(target)
        }, 10)
      }

      function onSelectionChange() {
        var selection = window.getSelection()
        if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) hide()
      }

      async function onSave() {
        if (pending === null) return
        var target = pending
        button.disabled = true
        labelSpan.textContent = '保存中…'
        try {
          await addBookmark({
            sessionId: store.getSessionId() || '',
            anchorKey: target.anchorKey,
            quote: target.quote,
            prefix: target.prefix,
            suffix: target.suffix
          })
          labelSpan.textContent = '✓ 已收藏'
          highlightRange(target.range, target.row, 2600)
          setTimeout(hide, 900)
        } catch (error) {
          labelSpan.textContent = '收藏失败'
          button.title = String((error && error.message) || error)
          setTimeout(hide, 1600)
        } finally {
          button.disabled = false
        }
      }

      document.addEventListener('mouseup', onMouseUp, true)
      document.addEventListener('selectionchange', onSelectionChange, true)
      button.addEventListener('mousedown', function (event) {
        // 保住选区，别让按钮的 mousedown 清掉它
        event.preventDefault()
      })
      button.addEventListener('click', onSave)

      ctx.effect(
        function () {
          return function () {
            document.removeEventListener('mouseup', onMouseUp, true)
            document.removeEventListener('selectionchange', onSelectionChange, true)
            clearTimeout(settleTimer)
            bar.remove()
          }
        },
        NAME + ': selection bar'
      )
    }

    // ── 书签面板组件 ─────────────────────────────────────────────────────
    function formatTime(iso) {
      if (!iso) return ''
      var date = new Date(iso)
      if (isNaN(date.getTime())) return ''
      var pad = function (value) {
        return String(value).padStart(2, '0')
      }
      var now = new Date()
      var sameDay =
        date.getFullYear() === now.getFullYear() &&
        date.getMonth() === now.getMonth() &&
        date.getDate() === now.getDate()
      var clock = pad(date.getHours()) + ':' + pad(date.getMinutes())
      return sameDay ? clock : pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + clock
    }

    function selectCurrent(state) {
      return state === undefined || state === null ? undefined : state.current
    }

    function BookmarkEntry(props) {
      var bookmark = props.bookmark
      return h(
        'div',
        {
          className: props.isCurrent ? 'dsh-qbm-item dsh-qbm-item-current' : 'dsh-qbm-item'
        },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-qbm-item-main',
            onClick: function () {
              props.onJump(bookmark)
            },
            title: bookmark.quote
          },
          h(
            'span',
            { className: 'dsh-qbm-item-text' },
            bookmark.quote.length > 90 ? bookmark.quote.slice(0, 90) + '…' : bookmark.quote
          ),
          h('span', { className: 'dsh-qbm-item-time' }, formatTime(bookmark.created))
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-qbm-item-del',
            title: '删除这条书签',
            onClick: function (event) {
              event.stopPropagation()
              props.onRemove(bookmark)
            }
          },
          '×'
        )
      )
    }

    function BookmarkButton(props) {
      var useSessions = props !== undefined ? props.useSessions : undefined
      var useProjection = props !== undefined ? props.useProjection : undefined
      // 无条件调用，保证 hook 顺序稳定
      React.useSyncExternalStore(store.subscribe, store.getVersion)
      var sessionId = useSessions !== undefined ? useSessions(selectCurrent) : store.getSessionId()
      // turnOutline 投影带每一轮的 seq；跳回未加载轮次时要用它查 seq
      var outline = useProjection !== undefined ? useProjection('turnOutline') : undefined

      var openState = React.useState(false)
      var open = openState[0]
      var setOpen = openState[1]
      var listState = React.useState(null)
      var bookmarks = listState[0]
      var setBookmarks = listState[1]
      var busyState = React.useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var noticeState = React.useState('')
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      // 默认只看当前会话；没有会话 id 时退化为「全部」
      var scopeState = React.useState('session')
      var scope = scopeState[0]
      var setScope = scopeState[1]
      var rootRef = React.useRef(null)

      var hasSession = sessionId !== undefined && sessionId !== null && sessionId !== ''
      var effectiveScope = hasSession ? scope : 'all'

      React.useEffect(function () {
        slotMounted = true
        return function () {
          slotMounted = false
        }
      }, [])

      // 常驻加载：面板没打开时也要拿到总数，否则输入框右侧的角标永远是空的。
      React.useEffect(
        function () {
          var cancelled = false
          var scopeNow = hasSession ? scope : 'all'
          if (open) {
            setBusy(true)
            setNotice('')
          }
          fetchBookmarks(scopeNow, sessionId, false)
            .then(function (list) {
              if (!cancelled) setBookmarks(list)
            })
            .catch(function (error) {
              if (!cancelled && open) {
                setNotice('读取失败：' + String((error && error.message) || error))
              }
            })
            .finally(function () {
              if (!cancelled && open) setBusy(false)
            })
          return function () {
            cancelled = true
          }
        },
        [open, sessionId, version, hasSession, scope]
      )

      React.useEffect(
        function () {
          if (!open) return
          function onPointerDown(event) {
            var root = rootRef.current
            if (root !== null && !root.contains(event.target)) setOpen(false)
          }
          function onKeyDown(event) {
            if (event.key === 'Escape') setOpen(false)
          }
          document.addEventListener('pointerdown', onPointerDown)
          document.addEventListener('keydown', onKeyDown)
          return function () {
            document.removeEventListener('pointerdown', onPointerDown)
            document.removeEventListener('keydown', onKeyDown)
          }
        },
        [open]
      )

      var count = bookmarks === null ? 0 : bookmarks.length

      function sameSession(bookmark) {
        return (
          sessionId !== undefined &&
          sessionId !== '' &&
          bookmark.sessionId === sessionId
        )
      }

      function onJump(bookmark) {
        setOpen(false)
        jumpToBookmark(bookmark, sessionId, outline).then(function (result) {
          if (result !== 'ok') {
            setOpen(true)
            setNotice(
              result === 'not-found' ? '没找到那一行，可能需要先向上加载更早的历史' : '对话区还没就绪'
            )
            setTimeout(function () {
              setNotice('')
            }, 3000)
          }
        })
      }

      function onRemove(bookmark) {
        removeBookmark(bookmark.file)
          .then(function () {
            setBookmarks(function (list) {
              return (list || []).filter(function (entry) {
                return entry.file !== bookmark.file
              })
            })
          })
          .catch(function (error) {
            setNotice('删除失败：' + String((error && error.message) || error))
          })
      }

      function refresh() {
        setBusy(true)
        fetchBookmarks(effectiveScope, sessionId, true)
          .then(function (list) {
            setBookmarks(list)
            setNotice('')
          })
          .catch(function (error) {
            setNotice('刷新失败：' + String((error && error.message) || error))
          })
          .finally(function () {
            setBusy(false)
          })
      }

      var scopeSwitch = h(
        'div',
        { className: 'dsh-qbm-scope' },
        h(
          'button',
          {
            type: 'button',
            className:
              effectiveScope === 'session' ? 'dsh-qbm-scope-btn dsh-qbm-scope-on' : 'dsh-qbm-scope-btn',
            title: '只看当前会话的书签',
            onClick: function () {
              setScope('session')
            }
          },
          '本会话'
        ),
        h(
          'button',
          {
            type: 'button',
            className: effectiveScope === 'all' ? 'dsh-qbm-scope-btn dsh-qbm-scope-on' : 'dsh-qbm-scope-btn',
            title: '所有会话的书签',
            onClick: function () {
              setScope('all')
            }
          },
          '全部'
        )
      )

      return h(
        'div',
        { className: 'dsh-qbm', ref: rootRef },
        h(
          'button',
          {
            type: 'button',
            className: open ? 'dsh-qbm-trigger dsh-qbm-trigger-on' : 'dsh-qbm-trigger',
            title: effectiveScope === 'session' ? '本会话引文书签' : '全部引文书签',
            onClick: function () {
              setOpen(!open)
            }
          },
          h('span', { className: 'dsh-qbm-trigger-ico' }, '🔖'),
          bookmarks !== null && count > 0
            ? h('span', { className: 'dsh-qbm-badge' }, String(count))
            : null
        ),
        open
          ? h(
              'div',
              { className: 'dsh-qbm-panel' },
              h(
                'div',
                { className: 'dsh-qbm-head' },
                h('span', { className: 'dsh-qbm-title' }, '引文书签'),
                h(
                  'span',
                  { className: 'dsh-qbm-count' },
                  bookmarks === null ? '' : String(count) + ' 条'
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-qbm-refresh',
                    title: '刷新',
                    disabled: busy,
                    onClick: refresh
                  },
                  '↻'
                )
              ),
              hasSession ? scopeSwitch : null,
              notice !== '' ? h('div', { className: 'dsh-qbm-notice' }, notice) : null,
              h(
                'div',
                { className: 'dsh-qbm-list' },
                bookmarks === null
                  ? h('div', { className: 'dsh-qbm-empty' }, busy ? '读取中…' : '还没有书签')
                  : bookmarks.length === 0
                    ? h(
                        'div',
                        { className: 'dsh-qbm-empty' },
                        effectiveScope === 'session'
                          ? '这个会话还没有书签。选中一段话，点浮出的「书签」即可收藏'
                          : '还没有任何书签'
                      )
                    : bookmarks.map(function (bookmark) {
                        return h(BookmarkEntry, {
                          key: bookmark.file,
                          bookmark: bookmark,
                          isCurrent: effectiveScope === 'all' && sameSession(bookmark),
                          onJump: onJump,
                          onRemove: onRemove
                        })
                      })
              )
            )
          : null
      )
    }

    // ── 样式 ─────────────────────────────────────────────────────────────
    var CSS_TEXT = [
      '.dsh-qbm { position: relative; display: inline-flex; }',
      '.dsh-qbm-trigger {',
      '  position: relative; display: inline-flex; align-items: center; justify-content: center;',
      '  width: 30px; height: 30px; padding: 0; border: 0; border-radius: 8px;',
      '  background: transparent; color: var(--dsw-alias-label-secondary, #6b7280);',
      '  cursor: pointer; line-height: 1;',
      '}',
      '.dsh-qbm-trigger:hover, .dsh-qbm-trigger-on {',
      '  background: var(--dsw-alias-bg-skeleton, rgba(0, 0, 0, 0.06));',
      '}',
      '.dsh-qbm-trigger-ico { font-size: 14px; line-height: 1; }',
      '.dsh-qbm-badge {',
      '  position: absolute; top: 1px; right: 0; min-width: 13px; height: 13px; padding: 0 3px;',
      '  border-radius: 7px; background: #f59e0b; color: #fff; font-size: 9px; line-height: 13px;',
      '  text-align: center; font-weight: 600;',
      '}',
      '.dsh-qbm-panel {',
      '  position: absolute; bottom: calc(100% + 8px); right: -6px; z-index: 60;',
      '  width: 330px; max-height: min(60vh, 460px); display: flex; flex-direction: column;',
      '  border-radius: 12px; overflow: hidden;',
      '  background: var(--dsw-alias-bg-overlay, #fff);',
      '  border: 1px solid var(--dsw-alias-line-regular, rgba(0, 0, 0, 0.08));',
      '  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.16);',
      '  animation: dsh-qbm-in 120ms ease-out;',
      '}',
      '@keyframes dsh-qbm-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }',
      '.dsh-qbm-head {',
      '  display: flex; align-items: center; gap: 8px; padding: 10px 12px 8px;',
      '  border-bottom: 1px solid var(--dsw-alias-line-regular, rgba(0, 0, 0, 0.06));',
      '}',
      '.dsh-qbm-title { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary, #111); }',
      '.dsh-qbm-count { font-size: 11px; color: var(--dsw-alias-label-tertiary, #9ca3af); flex: 1; }',
      '.dsh-qbm-scope { display: flex; gap: 4px; padding: 8px 12px 2px; }',
      '.dsh-qbm-scope-btn {',
      '  padding: 3px 10px; border: 0; border-radius: 999px; cursor: pointer;',
      '  font-size: 11px; line-height: 1.6; background: transparent;',
      '  color: var(--dsw-alias-label-secondary, #6b7280);',
      '}',
      '.dsh-qbm-scope-btn:hover { background: var(--dsw-alias-bg-skeleton, rgba(0, 0, 0, 0.05)); }',
      '.dsh-qbm-scope-on {',
      '  background: rgba(245, 158, 11, 0.16); color: #b45309; font-weight: 600;',
      '}',
      '.dsh-qbm-refresh {',
      '  border: 0; background: transparent; cursor: pointer; font-size: 13px; line-height: 1;',
      '  color: var(--dsw-alias-label-secondary, #6b7280); padding: 4px; border-radius: 6px;',
      '}',
      '.dsh-qbm-refresh:hover { background: var(--dsw-alias-bg-skeleton, rgba(0, 0, 0, 0.06)); }',
      '.dsh-qbm-refresh:disabled { opacity: 0.45; cursor: default; }',
      '.dsh-qbm-notice {',
      '  margin: 8px 12px 0; padding: 6px 8px; border-radius: 8px; font-size: 11px; line-height: 1.5;',
      '  background: rgba(245, 158, 11, 0.12); color: #b45309;',
      '}',
      '.dsh-qbm-list { overflow-y: auto; overscroll-behavior: contain; padding: 6px; }',
      '.dsh-qbm-empty { padding: 22px 14px; text-align: center; font-size: 12px; line-height: 1.7; color: var(--dsw-alias-label-tertiary, #9ca3af); }',
      '.dsh-qbm-item { position: relative; display: flex; align-items: stretch; border-radius: 8px; }',
      '.dsh-qbm-item-current { box-shadow: inset 2px 0 0 rgba(245, 158, 11, 0.85); }',
      '.dsh-qbm-item:hover { background: var(--dsw-alias-bg-skeleton, rgba(0, 0, 0, 0.05)); }',
      '.dsh-qbm-item-main {',
      '  flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px;',
      '  padding: 8px 26px 8px 8px; border: 0; border-radius: 8px; background: transparent;',
      '  cursor: pointer; text-align: left;',
      '}',
      '.dsh-qbm-item-text {',
      '  font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-primary, #1f2937);',
      '  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;',
      '}',
      '.dsh-qbm-item-time { font-size: 10px; color: var(--dsw-alias-label-tertiary, #9ca3af); }',
      '.dsh-qbm-item-del {',
      '  position: absolute; top: 4px; right: 4px; width: 20px; height: 20px; padding: 0;',
      '  border: 0; border-radius: 6px; background: transparent; cursor: pointer;',
      '  font-size: 13px; line-height: 1; color: var(--dsw-alias-label-tertiary, #9ca3af);',
      '  opacity: 0; transition: opacity 100ms;',
      '}',
      '.dsh-qbm-item:hover .dsh-qbm-item-del { opacity: 1; }',
      '.dsh-qbm-item-del:hover { background: rgba(239, 68, 68, 0.12); color: #ef4444; }',
      '.dsh-qbm-bar {',
      '  position: fixed; z-index: 2147483000; transform: translateX(-50%);',
      '  opacity: 0; pointer-events: none; transition: opacity 120ms ease-out;',
      '}',
      '.dsh-qbm-bar-visible { opacity: 1; pointer-events: auto; }',
      '.dsh-qbm-bar-btn {',
      '  display: inline-flex; align-items: center; gap: 4px; padding: 5px 10px;',
      '  border: 1px solid var(--dsw-alias-line-regular, rgba(0, 0, 0, 0.1)); border-radius: 999px;',
      '  background: var(--dsw-alias-bg-overlay, #fff); color: var(--dsw-alias-label-primary, #111);',
      '  font-size: 12px; line-height: 1.4; cursor: pointer; white-space: nowrap;',
      '  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.14);',
      '}',
      '.dsh-qbm-bar-btn:hover { background: var(--dsw-alias-bg-skeleton, #f3f4f6); }',
      '.dsh-qbm-bar-btn:disabled { opacity: 0.7; cursor: default; }',
      '.dsh-qbm-bar-ico { font-size: 11px; line-height: 1; }',
      '.dsh-qbm-flash { animation: dsh-qbm-flash 600ms ease-out 3; }',
      '@keyframes dsh-qbm-flash { 0%, 100% { background: transparent; } 50% { background: rgba(245, 158, 11, 0.14); } }',
      '::highlight(' + HIGHLIGHT_NAME + ') { background-color: rgba(245, 158, 11, 0.42); color: inherit; }'
    ].join('\n')

    function installStyles(ctx) {
      var existing = document.querySelector('style[data-plugin="' + NAME + '"]')
      if (existing !== null) existing.remove()
      var style = document.createElement('style')
      style.setAttribute('data-plugin', NAME)
      style.textContent = CSS_TEXT
      document.head.appendChild(style)
      ctx.effect(
        function () {
          return function () {
            style.remove()
          }
        },
        NAME + ': styles'
      )
    }

    // ── 插件入口 ─────────────────────────────────────────────────────────
    // sessions 必须声明：浮条在 React 树之外，靠这里订阅当前会话 id。
    var inject = ['slots', 'sessions', 'locale']
    var NS = 'quote-bookmarks'

    var DICT = {
      zh: {
        'qbm.title': '引文书签',
        'qbm.bar': '书签',
        'qbm.empty': '选中对话里的一段话，点浮出的「书签」即可收藏'
      },
      en: {
        'qbm.title': 'Quote bookmarks',
        'qbm.bar': 'Bookmark',
        'qbm.empty': 'Select a passage in the conversation, then click the bookmark button'
      }
    }

    function apply(ctx) {
      pluginCtx = ctx
      installStyles(ctx)
      installSelectionBar(ctx)

      // 注册文案命名空间：槽位条目带 locale 时，渲染器会把 t 注入组件
      var locale = ctx.get('locale')
      if (locale !== undefined && locale !== null && typeof locale.register === 'function') {
        ctx.effect(
          function () {
            return locale.register(NS, DICT)
          },
          NAME + ': locale'
        )
      }

      // 跟踪当前会话：浮条收藏时要把 sessionId 一起落盘。
      var sessions = ctx.sessions !== undefined ? ctx.sessions : ctx.get('sessions')
      if (sessions !== undefined && sessions !== null && sessions.list !== undefined) {
        var list = sessions.list
        var sync = function () {
          try {
            var snapshot = list.getSnapshot()
            store.setSessionId(
              snapshot === undefined || snapshot === null ? undefined : snapshot.current
            )
          } catch {
            /* 快照不可用就保持原值 */
          }
        }
        sync()
        var unsubscribe = list.subscribe(sync)
        ctx.effect(
          function () {
            return function () {
              unsubscribe()
            }
          },
          NAME + ': session watch'
        )
      }

      ctx.slots.inject('conversation.input.right', function () {
        try {
          return ctx.slots.register(
            {
              name: 'conversation.input.right',
              id: 'quote-bookmarks',
              order: 30,
              locale: NS
            },
            BookmarkButton
          )
        } catch (error) {
          showDiagnostic('注册输入框槽位失败：' + String((error && error.message) || error))
          return function () {}
        }
      })

      // 渲染期崩溃会被槽位注册表拦下并让条目退休，这里把它变成看得见的提示
      if (typeof ctx.slots.onEntryError === 'function') {
        var offError = ctx.slots.onEntryError(function (key, entry, error) {
          if (String(key) !== 'conversation.input.right') return
          showDiagnostic('书签入口渲染出错：' + String((error && error.message) || error))
        })
        ctx.effect(
          function () {
            return function () {
              offError()
            }
          },
          NAME + ': entry error watch'
        )
      }

      // 兜底自检：有会话却迟迟没把按钮挂进输入框，说明槽位没渲染
      var mountTimer = setTimeout(function () {
        if (!slotMounted && store.getSessionId() !== undefined) {
          showDiagnostic('书签按钮没有出现在输入框右侧（槽位未渲染）')
        }
      }, 6000)
      ctx.effect(
        function () {
          return function () {
            clearTimeout(mountTimer)
          }
        },
        NAME + ': mount check'
      )
    }

    exports.name = NAME
    exports.inject = inject
    exports.apply = apply
    return module.exports
  }
})
