/**
 * API requests report to the connection state (#1398): a network error
 * or a 5xx answer shows "Connection unstable", a 2xx or 3xx answer clears
 * it, and a 4xx answer or a request the caller aborted changes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { onlineManager } from '@tanstack/vue-query'
import { apiFetch, setConnectionReporter } from '../src/client/api/_request.js'
import { configureConnectionState, useConnectionState } from '../src/client/stores/connectionState.js'
import { api } from '../src/client/api/client.js'
import { getAsset } from '../src/client/api/assets.js'
import { useArchiveStore } from '../src/client/stores/archive.js'
import { useValidationScannerStore } from '../src/client/stores/validationScanner.js'

const fetchMock = vi.fn()
let heartbeatResult = false

beforeEach(() => {
  setActivePinia(createPinia())
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  heartbeatResult = false
  configureConnectionState({ manualMode: true, heartbeatFn: async () => heartbeatResult })
  const connection = useConnectionState()
  setConnectionReporter({
    failure: () => connection.reportFailure(),
    success: sentAt => connection.reportSuccess(sentAt),
  })
})

afterEach(() => {
  setConnectionReporter(null)
  vi.unstubAllGlobals()
  onlineManager.setOnline(true)
})

const json = (status: number) =>
  new Response(JSON.stringify(status < 400 ? {} : { code: 'X', detail: 'x' }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

describe('apiFetch reports to the connection state', () => {
  it('a network error moves online to degraded', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(apiFetch('/admin/api/v1/pages')).rejects.toThrow(TypeError)
    expect(useConnectionState().status).toBe('degraded')
  })

  it('a 5xx answer moves online to degraded', async () => {
    fetchMock.mockResolvedValueOnce(json(503))
    const res = await apiFetch('/admin/api/v1/pages')
    expect(res.status).toBe(503)
    expect(useConnectionState().status).toBe('degraded')
  })

  it('a 4xx answer changes nothing, online or degraded', async () => {
    const connection = useConnectionState()
    fetchMock.mockResolvedValueOnce(json(404))
    await apiFetch('/admin/api/v1/pages/missing')
    expect(connection.status).toBe('online')

    connection.reportFailure()
    fetchMock.mockResolvedValueOnce(json(409))
    await apiFetch('/admin/api/v1/pages/home')
    expect(connection.status).toBe('degraded')
  })

  it('a request the caller aborted changes nothing', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('The user aborted a request.', 'AbortError'))
    await expect(apiFetch('/admin/api/v1/pages')).rejects.toThrow()
    expect(useConnectionState().status).toBe('online')
  })

  it('three failed checks after a failed request show Offline; one successful request clears it', async () => {
    const connection = useConnectionState()
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await apiFetch('/admin/api/v1/pages').catch(() => {})
    expect(connection.status).toBe('degraded')

    await connection.tick()
    await connection.tick()
    expect(connection.status).toBe('degraded')
    await connection.tick()
    expect(connection.status).toBe('offline')

    fetchMock.mockResolvedValueOnce(json(200))
    await apiFetch('/admin/api/v1/pages')
    expect(connection.status).toBe('online')
    expect(connection.consecutiveFailures).toBe(0)
    expect(onlineManager.isOnline()).toBe(true)
  })
})

describe('answers to requests sent before the connection dropped (#1786)', () => {
  // An answer already on its way when the browser goes offline says nothing
  // about the connection now. Clearing the state on it left the admin
  // "online" with no check scheduled, so Offline never showed.
  function deferred(): { promise: Promise<Response>; resolve: (r: Response) => void } {
    let resolve!: (r: Response) => void
    const promise = new Promise<Response>(r => {
      resolve = r
    })
    return { promise, resolve }
  }

  it('a 2xx answer to a request sent before the browser went offline keeps the state degraded', async () => {
    const connection = useConnectionState()
    const answer = deferred()
    fetchMock.mockReturnValueOnce(answer.promise)
    const inFlight = apiFetch('/admin/api/v1/compare')
    connection._onNavigatorOffline()
    answer.resolve(json(200))
    await inFlight
    expect(connection.status).toBe('degraded')
  })

  it('a 2xx answer to a request sent before an earlier request failed keeps the state degraded', async () => {
    const connection = useConnectionState()
    const answer = deferred()
    fetchMock.mockReturnValueOnce(answer.promise)
    const inFlight = apiFetch('/admin/api/v1/compare')
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await apiFetch('/admin/api/v1/pages').catch(() => {})
    answer.resolve(json(200))
    await inFlight
    expect(connection.status).toBe('degraded')
  })

  it('a 2xx answer to a request sent while degraded, before the browser went offline, keeps the state degraded', async () => {
    const connection = useConnectionState()
    connection.reportFailure()
    const answer = deferred()
    fetchMock.mockReturnValueOnce(answer.promise)
    const inFlight = apiFetch('/admin/api/v1/compare')
    connection._onNavigatorOffline()
    answer.resolve(json(200))
    await inFlight
    expect(connection.status).toBe('degraded')
  })

  it('a heartbeat sent while degraded, before the browser went offline, keeps the state degraded', async () => {
    const connection = useConnectionState()
    connection.reportFailure()
    heartbeatResult = true
    const inFlight = connection.tick()
    connection._onNavigatorOffline()
    await inFlight
    expect(connection.status).toBe('degraded')
  })

  it('a 2xx answer to a request sent after the connection dropped clears it', async () => {
    const connection = useConnectionState()
    connection._onNavigatorOffline()
    fetchMock.mockResolvedValueOnce(json(200))
    await apiFetch('/admin/api/v1/pages')
    expect(connection.status).toBe('online')
  })
})

describe('admin API calls go through apiFetch', () => {
  it('page reads report a 5xx', async () => {
    fetchMock.mockResolvedValueOnce(json(502))
    await expect(api.getPage('home')).rejects.toThrow()
    expect(useConnectionState().status).toBe('degraded')
  })

  it('asset reads report a network error', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(getAsset('hero')).rejects.toThrow()
    expect(useConnectionState().status).toBe('degraded')
  })

  it('archiving a page reports a 503', async () => {
    fetchMock.mockResolvedValueOnce(json(503))
    const archive = useArchiveStore()
    archive.askArchive({ kind: 'page', name: 'landing', archived: false })
    await archive.confirmArchive({})
    expect(useConnectionState().status).toBe('degraded')
  })

  it('the validation scan reports a network error', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await useValidationScannerStore().refresh()
    expect(useConnectionState().status).toBe('degraded')
  })
})
