import path from 'path'
import fs from 'fs'
import {
  app,
  BrowserWindow,
  globalShortcut,
  Menu,
  nativeImage,
  Notification,
  screen,
  shell,
  Tray,
} from 'electron'
import { ConnectorSyncManager } from './connectors/manager'
import { LocalDatabase } from './db'
import { registerIpcHandlers } from './ipc'
import { LLMClient } from './llm'
import { MemoryConsolidator, MemoryExtractor, MemoryRetriever } from './memory'
import { ProactiveEngine } from './proactive'
import { Repository } from './repository'
import { DesktopScheduler } from './scheduler'

let mainWindow: BrowserWindow | null = null
let quickWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuitting = false
let db: LocalDatabase | null = null
let scheduler: DesktopScheduler | null = null

function resolveAssetPath(filename: string): string {
  const candidates = [
    path.join(app.getAppPath(), 'build', filename),
    path.join(process.resourcesPath, 'build', filename),
    path.join(__dirname, '../../build', filename),
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return candidates[0]
}

function getRendererUrl(hash = ''): string {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    return hash ? `${devUrl}#${hash}` : devUrl
  }
  return ''
}

function loadRenderer(win: BrowserWindow, hash = ''): void {
  const devUrl = getRendererUrl(hash)
  if (devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'), hash ? { hash } : undefined)
  }
}

function broadcastDataUpdated(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('nora:dataUpdated')
    }
  }
}

function createMainWindow(): BrowserWindow {
  const iconPath = resolveAssetPath('icon.png')
  const win = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 780,
    minHeight: 560,
    title: 'Nora · 个人记忆与伴侣空间',
    backgroundColor: '#f6f3ec',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 16 } : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  win.once('ready-to-show', () => {
    win.show()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  // Keep running quietly in system tray / menu bar when closed
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault()
      win.hide()
    }
  })

  loadRenderer(win)
  return win
}

function openMainWindow(targetTab?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow()
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  if (targetTab) {
    mainWindow.webContents.send('nora:navigateTab', targetTab)
  }
}

function createQuickWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 640,
    height: 460,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#f6f3ec',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  win.on('blur', () => {
    if (win.isVisible()) win.hide()
  })

  loadRenderer(win, 'quick')
  return win
}

function toggleQuickWindow(): void {
  if (!quickWindow || quickWindow.isDestroyed()) {
    quickWindow = createQuickWindow()
  }
  if (quickWindow.isVisible()) {
    quickWindow.hide()
    return
  }

  // Center near upper-middle of active cursor display (Spotlight feel)
  const cursorPt = screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(cursorPt)
  const { x, y, width, height } = display.workArea
  const [w, h] = quickWindow.getSize()
  const targetX = Math.round(x + (width - w) / 2)
  const targetY = Math.round(y + Math.max(48, (height - h) * 0.24))
  quickWindow.setPosition(targetX, targetY)
  quickWindow.show()
  quickWindow.focus()
}

function hideQuickWindow(): void {
  if (quickWindow && !quickWindow.isDestroyed()) {
    quickWindow.hide()
  }
}

function rebindGlobalShortcut(accelerator: string): boolean {
  globalShortcut.unregisterAll()
  const clean = (accelerator || '').trim()
  if (!clean) return false
  try {
    return globalShortcut.register(clean, () => {
      toggleQuickWindow()
    })
  } catch {
    return false
  }
}

function setupTray(connectors: ConnectorSyncManager): void {
  const trayPath = resolveAssetPath('tray.png')
  let icon = fs.existsSync(trayPath)
    ? nativeImage.createFromPath(trayPath).resize({ width: 18, height: 18 })
    : nativeImage.createEmpty()

  if (process.platform === 'darwin' && !icon.isEmpty()) {
    icon = icon.resize({ width: 18, height: 18 })
  }

  tray = new Tray(icon)
  tray.setToolTip('Nora · 个人记忆与伴侣空间')

  const menu = Menu.buildFromTemplate([
    { label: '打开 Nora 主窗口', click: () => openMainWindow('chat') },
    { label: '快捷浮窗对话', click: () => toggleQuickWindow() },
    { type: 'separator' },
    { label: '记忆与画像', click: () => openMainWindow('memory') },
    { label: '关注与日程', click: () => openMainWindow('loops') },
    { label: '数据源中心', click: () => openMainWindow('sources') },
    {
      label: '立即同步全部数据源',
      click: () => {
        void connectors.sync('all', 'tray').then(() => broadcastDataUpdated())
      },
    },
    { type: 'separator' },
    {
      label: '退出 Nora',
      click: () => {
        isQuitting = true
        app.quit()
      },
    },
  ])

  tray.setContextMenu(menu)
  tray.on('double-click', () => openMainWindow('chat'))
}

function showNativeNotification(title: string, body: string): void {
  if (!Notification.isSupported()) return
  const notif = new Notification({
    title,
    body,
    silent: false,
  })
  notif.on('click', () => {
    openMainWindow('chat')
  })
  notif.show()
}

const gotSingleLock = app.requestSingleInstanceLock()
if (!gotSingleLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    openMainWindow()
  })

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.kaedezzz.nora')

    const dbPath = path.join(app.getPath('userData'), 'nora.db')
    db = new LocalDatabase(dbPath)
    await db.init()

    const repo = new Repository(db)
    const llm = new LLMClient(repo)
    const retriever = new MemoryRetriever(repo)
    const extractor = new MemoryExtractor(repo, llm)
    const consolidator = new MemoryConsolidator(repo, llm)
    const proactive = new ProactiveEngine(repo, llm, showNativeNotification)
    const connectors = new ConnectorSyncManager(repo, llm)
    scheduler = new DesktopScheduler(repo, connectors, consolidator, proactive)
    scheduler.setOnDataUpdated(broadcastDataUpdated)

    registerIpcHandlers({
      dbPath,
      repo,
      llm,
      retriever,
      extractor,
      consolidator,
      proactive,
      connectors,
      scheduler,
      openMainWindow,
      hideQuickWindow,
      rebindGlobalShortcut,
      broadcastDataUpdated,
    })

    mainWindow = createMainWindow()
    quickWindow = createQuickWindow()
    setupTray(connectors)

    const shortcut = repo.getSetting('global_shortcut', 'CommandOrControl+Shift+Space')
    rebindGlobalShortcut(shortcut)

    scheduler.start()

    app.on('activate', () => {
      openMainWindow()
    })
  })

  app.on('before-quit', () => {
    isQuitting = true
    globalShortcut.unregisterAll()
    scheduler?.stop()
    db?.close()
  })
}
