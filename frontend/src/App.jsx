import { useEffect, useRef, useState } from 'react'
import { EditorView, basicSetup } from 'codemirror'
import { RGA } from '../../shared/crdt.js'
import { io } from 'socket.io-client'
import './App.css'

const siteId = Math.random().toString(36).slice(2)

function getRoomId() {
  const match = window.location.pathname.match(/^\/room\/([^/]+)/)
  if (match) return match[1]
  const id = Math.random().toString(36).slice(2)
  window.history.replaceState(null, '', `/room/${id}`)
  return id
}

const roomId = getRoomId()

export default function App() {
  const containerRef = useRef(null)
  const [offline, setOffline] = useState(false)
  const [rateLimited, setRateLimited] = useState(false)
  const [waking, setWaking] = useState(false)

  useEffect(() => {
    let rga = new RGA()
    let clock = 0
    let isRemote = false
    let isConnected = true
    let roomToken = null
    const offlineQueue = []

    const snapshotIds = () => rga.visibleNodes().map((n) => n.id)

    const backendUrl = import.meta.env.VITE_BACKEND_URL ?? 'http://localhost:3001'

    let socket
    let view
    let cancelled = false

    // Poll /health until backend is awake (handles Render free-tier cold start)
    async function waitForBackend() {
      try {
        const res = await fetch(`${backendUrl}/health`)
        if (res.ok) return
      } catch { /* not up yet */ }
      setWaking(true)
      while (!cancelled) {
        await new Promise((r) => setTimeout(r, 2000))
        try {
          const res = await fetch(`${backendUrl}/health`)
          if (res.ok) { setWaking(false); return }
        } catch { /* still waking */ }
      }
    }

    waitForBackend().then(() => {
      if (cancelled) return

      socket = io(backendUrl)

      view = new EditorView({
        doc: '',
        extensions: [
          basicSetup,
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || isRemote) return

            const snapshot = snapshotIds()
            const idAt = (pos) => pos === 0 ? null : snapshot[pos - 1]
            const localOps = []

            update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
              for (let i = toA - 1; i >= fromA; i--) {
                const id = idAt(i + 1)
                if (id) { rga.delete(id); localOps.push({ type: 'delete', id }) }
              }
              const text = inserted.toString()
              let afterId = idAt(fromA)
              for (const ch of text) {
                const id = { siteId, clock: clock++ }
                rga.insert(id, ch, afterId)
                localOps.push({ type: 'insert', id, value: ch, afterId })
                afterId = id
              }
            })

            const crdtText = rga.toText()
            const editorText = view.state.doc.toString()
            if (crdtText !== editorText) {
              console.warn('[CRDT] mismatch', { crdt: crdtText, editor: editorText })
            }

            for (const op of localOps) {
              if (isConnected) socket.emit('crdt-op', roomId, op)
              else offlineQueue.push(op)
            }
          }),
        ],
        parent: containerRef.current,
      })

      function seedFromText(text) {
        rga = new RGA()
        let afterId = null
        for (const ch of text) {
          const id = { siteId: '__init__', clock: clock++ }
          rga.insert(id, ch, afterId)
          afterId = id
        }
        isRemote = true
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: text },
          selection: { anchor: Math.min(view.state.selection.main.anchor, text.length) },
        })
        isRemote = false
      }

      function applyRemoteOp(op) {
        try {
          if (op.type === 'insert') rga.insert(op.id, op.value, op.afterId ?? null)
          else if (op.type === 'delete') rga.delete(op.id)
        } catch (e) {
          console.warn('[CRDT] remote op failed, skipping:', op, e.message)
          return
        }
        const newText = rga.toText()
        const oldText = view.state.doc.toString()
        if (newText === oldText) return
        isRemote = true
        view.dispatch({
          changes: { from: 0, to: oldText.length, insert: newText },
          selection: { anchor: Math.min(view.state.selection.main.anchor, newText.length) },
        })
        isRemote = false
      }

      socket.on('crdt-op', applyRemoteOp)

      socket.on('joined', ({ token, text, ops }) => {
        roomToken = token
        if (offlineQueue.length > 0) {
          const queue = offlineQueue.splice(0)
          const flush = new Promise((resolve) => {
            queue.forEach((op, i) => {
              const isLast = i === queue.length - 1
              if (isLast) socket.emit('crdt-op', roomId, op, resolve)
              else socket.emit('crdt-op', roomId, op)
            })
          })
          flush.then(() => socket.emit('join-room', roomId, roomToken))
          return
        }
        // Rebuild RGA from the real op log so afterId references are always valid
        if (ops && ops.length > 0) {
          rga = new RGA()
          for (const op of ops) {
            try {
              if (op.type === 'insert') rga.insert(op.id, op.value, op.afterId ?? null)
              else if (op.type === 'delete') rga.delete(op.id)
            } catch (e) {
              console.warn('[CRDT] replay op failed:', op, e.message)
            }
          }
          isRemote = true
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: text },
            selection: { anchor: Math.min(view.state.selection.main.anchor, text.length) },
          })
          isRemote = false
        } else {
          seedFromText(text)
        }
      })

      socket.on('rate-limited', () => {
        setRateLimited(true)
        setTimeout(() => setRateLimited(false), 2000)
      })

      socket.on('connect', () => {
        if (!isConnected) {
          socket.emit('join-room', roomId, roomToken)
        }
        isConnected = true
        setOffline(false)
      })

      socket.on('disconnect', () => {
        isConnected = false
        setOffline(true)
      })

      socket.emit('join-room', roomId, null)
    })

    return () => {
      cancelled = true
      socket?.disconnect()
      view?.destroy()
    }
  }, [])

  return (
    <div style={{ fontFamily: 'monospace', fontSize: 12 }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '6px 12px', color: '#888', borderBottom: '1px solid #eee',
      }}>
        <span>room: {roomId}</span>
        {waking && (
          <span style={{ background: '#6366f1', color: '#fff', borderRadius: 4, padding: '1px 8px', fontSize: 11 }}>
            Connecting…
          </span>
        )}
        {offline && (
          <span style={{ background: '#f59e0b', color: '#fff', borderRadius: 4, padding: '1px 8px', fontSize: 11 }}>
            Offline — reconnecting…
          </span>
        )}
        {rateLimited && (
          <span style={{ background: '#ef4444', color: '#fff', borderRadius: 4, padding: '1px 8px', fontSize: 11 }}>
            Slow down — rate limited
          </span>
        )}
      </div>
      <div ref={containerRef} id="editor" />
    </div>
  )
}
