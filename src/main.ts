import './style.css'
import { Browser } from '@capacitor/browser'
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem'
import { Capacitor } from '@capacitor/core'

type DownloadItem = {
  id: string
  url: string
  name: string
  mimeType: string
  sizeBytes: number
  path: string // logical path we wrote to
}

const STORAGE_KEY = 'downloads:list:v1'

const appRoot = document.querySelector<HTMLDivElement>('#app')!
appRoot.innerHTML = `
  <div class="container">
    <h1>File Downloader + Viewer</h1>
    <form id="download-form" class="row">
      <input id="url-input" type="url" placeholder="Enter file URL (PDF/JPG)" required />
      <button id="download-btn" type="submit">Download</button>
    </form>
    <div id="progress" class="progress hidden">
      <div id="progress-bar" class="bar" style="width:0%"></div>
      <span id="progress-text">0%</span>
    </div>
    <h2>Downloaded Files</h2>
    <ul id="files" class="list"></ul>
  </div>
`

const form = document.getElementById('download-form') as HTMLFormElement
const urlInput = document.getElementById('url-input') as HTMLInputElement
const progress = document.getElementById('progress') as HTMLDivElement
const progressBar = document.getElementById('progress-bar') as HTMLDivElement
const progressText = document.getElementById('progress-text') as HTMLSpanElement
const filesList = document.getElementById('files') as HTMLUListElement

// State
let downloads: DownloadItem[] = []
const objectUrls = new Set<string>()

let unloadHookInstalled = false
function ensureUnloadHook() {
  if (unloadHookInstalled) return
  unloadHookInstalled = true
  window.addEventListener('beforeunload', () => {
    for (const u of objectUrls) {
      try { URL.revokeObjectURL(u) } catch {}
    }
    objectUrls.clear()
  })
}

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(downloads))
}

function loadState() {
  const raw = localStorage.getItem(STORAGE_KEY)
  downloads = raw ? (JSON.parse(raw) as DownloadItem[]) : []
}

function prettySize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = bytes
  let unitIndex = 0
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024
    unitIndex++
  }
  return `${size.toFixed(1)} ${units[unitIndex]}`
}

function renderList() {
  filesList.innerHTML = ''
  if (downloads.length === 0) {
    const empty = document.createElement('li')
    empty.textContent = 'No files yet. Paste a URL to download.'
    empty.className = 'empty'
    filesList.appendChild(empty)
    return
  }
  for (const item of downloads) {
    const li = document.createElement('li')
    li.className = 'list-item'
    const name = document.createElement('div')
    name.className = 'file-name'
    name.textContent = item.name
    const meta = document.createElement('div')
    meta.className = 'file-meta'
    meta.textContent = `${item.mimeType} • ${prettySize(item.sizeBytes)}`
    const actions = document.createElement('div')
    actions.className = 'actions'
    const openBtn = document.createElement('button')
    openBtn.textContent = 'Open'
    openBtn.addEventListener('click', () => openItem(item))
    const delBtn = document.createElement('button')
    delBtn.textContent = 'Delete'
    delBtn.className = 'danger'
    delBtn.addEventListener('click', () => deleteItem(item))
    actions.appendChild(openBtn)
    actions.appendChild(delBtn)
    li.appendChild(name)
    li.appendChild(meta)
    li.appendChild(actions)
    filesList.appendChild(li)
  }
}

function showProgress(percent: number) {
  progress.classList.remove('hidden')
  const clamped = Math.max(0, Math.min(100, Math.floor(percent)))
  progressBar.style.width = `${clamped}%`
  progressText.textContent = `${clamped}%`
}

function hideProgress() {
  progress.classList.add('hidden')
  progressBar.style.width = '0%'
  progressText.textContent = '0%'
}

function fileNameFromUrl(url: string): string {
  try {
    const u = new URL(url)
    const last = u.pathname.split('/').filter(Boolean).pop() || 'download'
    return decodeURIComponent(last)
  } catch (_) {
    return 'download'
  }
}

async function ensureDownloadDir(): Promise<void> {
  try {
    await Filesystem.mkdir({ path: 'downloads', directory: Directory.Data, recursive: true })
  } catch (e: unknown) {
    // ignore if exists
  }
}

const PROXY_BASE = (import.meta as any).env?.VITE_PROXY_URL || 'http://localhost:5179'

function isSupportedContentType(ct: string | null): boolean {
  if (!ct) return false
  const lower = ct.toLowerCase()
  return lower.startsWith('application/pdf') || lower.startsWith('image/jpeg') || lower.startsWith('image/jpg')
}

async function fetchStream(url: string): Promise<Response> {
  // Try direct fetch first
  try {
    const res = await fetch(url)
    if (res.ok && res.body && isSupportedContentType(res.headers.get('content-type'))) return res
    // If not ok, try proxy
  } catch (_) {
    // Network/CORS -> try proxy
  }
  const proxied = `${PROXY_BASE}/proxy?url=${encodeURIComponent(url)}`
  const res2 = await fetch(proxied)
  if (!res2.ok || !res2.body || !isSupportedContentType(res2.headers.get('content-type'))) {
    throw new Error(`Failed to download via proxy (${res2.status})`)
  }
  return res2
}

async function downloadAndSave(url: string): Promise<DownloadItem> {
  showProgress(0)
  const response = await fetchStream(url)
  if (!response.ok || !response.body) {
    hideProgress()
    throw new Error(`Failed to download (${response.status})`)
  }

  const total = Number(response.headers.get('content-length') || 0)
  const mimeType = response.headers.get('content-type') || 'application/octet-stream'
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      received += value.byteLength
      if (total > 0) {
        showProgress((received / total) * 100)
      } else {
        // Indeterminate; animate to 90%
        const pseudo = Math.min(90, Math.floor(received / 50000))
        showProgress(pseudo)
      }
    }
  }

  const blob = new Blob(chunks, { type: mimeType })
  const arrayBuf = await blob.arrayBuffer()
  const bytes = new Uint8Array(arrayBuf)

  // Convert to base64 for Filesystem web compatibility
  const toBase64 = (u8: Uint8Array): string => {
    let binary = ''
    const chunkSize = 0x8000
    for (let i = 0; i < u8.length; i += chunkSize) {
      const chunk = u8.subarray(i, i + chunkSize)
      binary += String.fromCharCode.apply(null, Array.from(chunk) as unknown as number[])
    }
    return btoa(binary)
  }
  const base64Data = toBase64(bytes)

  await ensureDownloadDir()
  const name = fileNameFromUrl(url)
  const downloadPath = `downloads/${Date.now()}_${name}`
  await Filesystem.writeFile({
    path: downloadPath,
    directory: Directory.Data,
    data: base64Data,
    encoding: Encoding.BASE64,
    recursive: true,
  })

  hideProgress()
  const item: DownloadItem = {
    id: crypto.randomUUID(),
    url,
    name,
    mimeType,
    sizeBytes: bytes.byteLength,
    path: downloadPath,
  }
  return item
}

async function openItem(item: DownloadItem) {
  try {
    if (Capacitor.isNativePlatform()) {
      // On native, derive a file:// URI via getUri then open with Browser
      // getUri is supported natively
      // @ts-ignore - types might mark web-only, but is available on native
      const uriRes = await Filesystem.getUri({ path: item.path, directory: Directory.Data })
      const target = uriRes.uri || uriRes.path || uriRes.nativeURL
      if (target) {
        await Browser.open({ url: target })
        return
      }
    }
    // Fallback/web: read base64 and open Blob URL
    const dataRes = await Filesystem.readFile({ path: item.path, directory: Directory.Data, encoding: Encoding.BASE64 })
    const base64 = dataRes.data as unknown as string
    const base64ToUint8 = (b64: string): Uint8Array => {
      const binary = atob(b64)
      const len = binary.length
      const bytes = new Uint8Array(len)
      for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i)
      return bytes
    }
    const byteArray = base64ToUint8(base64)
    const blob = new Blob([byteArray], { type: item.mimeType })
    const url = URL.createObjectURL(blob)
    ensureUnloadHook()
    objectUrls.add(url)
    window.open(url, '_blank')
    // Safety cleanup after 10 minutes
    setTimeout(() => {
      try { URL.revokeObjectURL(url) } catch {}
      objectUrls.delete(url)
    }, 10 * 60 * 1000)
  } catch (e) {
    alert('Failed to open file.')
  }
}

async function deleteItem(item: DownloadItem) {
  try {
    await Filesystem.deleteFile({ path: item.path, directory: Directory.Data })
  } catch (_) {
    // ignore
  }
  downloads = downloads.filter(d => d.id !== item.id)
  saveState()
  renderList()
}

form.addEventListener('submit', async (ev) => {
  ev.preventDefault()
  const url = urlInput.value.trim()
  if (!url) return
  ;(document.getElementById('download-btn') as HTMLButtonElement).disabled = true
  try {
    const item = await downloadAndSave(url)
    downloads.unshift(item)
    saveState()
    renderList()
    urlInput.value = ''
  } catch (e: unknown) {
    alert(e instanceof Error ? e.message : 'Download failed')
  } finally {
    ;(document.getElementById('download-btn') as HTMLButtonElement).disabled = false
    hideProgress()
  }
})

// Boot
loadState()
renderList()
