import '@babel/polyfill'
import WorkerUtils from './WorkerUtils'
import Zip from './zip/Zip'
import ZipUtils from './zip/ZipUtils'
const Utils = new WorkerUtils('DownZipServiceWorker')

// /////////// GLOBAL OBJECTS /////////// //
const zipMap = {}

// Create channels for communicating fetch init parameters, errors, etc.
let fetchInitChannel
let progressReportChannel
let errorReportChannel

class BC {
    #port
    onmessage

    constructor (port) {
        this.#port = port
        this.onmessage = null
        this.#port.onmessage = e => {
            if (this.onmessage) {
                this.onmessage (e)
            }
        }
    }

    postMessage (msg) {
        this.#port.postMessage(msg)
    }
}

function createBroadcastChannel ({port, name}) {
    if (port) {
        return new BC(port)
    }

    try {
        return new BroadcastChannel(name)
    } catch (err) {
        Utils.error(`Error creating BroadcastChannel for ${name}`)
    }
}

const getFetchInit = async () => {
    return await new Promise(resolve => {
        fetchInitChannel.onmessage = e => {
            resolve(e.data)
        }

        fetchInitChannel.postMessage('REQUEST')
    })
}

const reportProgress = (id, file, progFile, progFileset, progTotal, done) => {
    progressReportChannel.postMessage({ id, file, progFile, progFileset, progTotal, done })
}

const reportError = (id, file, err) => {
    errorReportChannel.postMessage({ id, file, err })
}

// ////////// MESSAGE HANDLERS ////////// //
const initialize = (data, comms) => {
    Utils.log(`Initialize called: ${JSON.stringify(data)}`)
    const {id, files, name, responseHeaders} = data
    const downloadSingleFile = data.downloadSingleFile === true && files.length === 1

    zipMap[id] = {
        files,
        name,
        responseHeaders,
        downloadSingleFile
    }

    if (!downloadSingleFile) {
        // Decide whether to use zip64
        const totalSizeBig = ZipUtils.calculateSize(files)
        Utils.log(`Total estimated file size: ${totalSizeBig}`)
        const zip64 = (totalSizeBig >= BigInt('0xFFFFFFFF'))

        // Start new Zip object and add it to the task
        zipMap[id].zip = new Zip(zip64)
        zipMap[id].sizeBig = totalSizeBig
    }

    // Acknowledge reception and create other communications channels
    if(comms.length > 0) {
        comms[0].postMessage({command: 'ACKNOWLEDGE'})
        fetchInitChannel = createBroadcastChannel({ port: comms[1], name: 'DOWNZIP_FETCH_INIT' })
        progressReportChannel = createBroadcastChannel({ port: comms[2], name: 'DOWNZIP_PROGRESS_REPORT' })
        errorReportChannel = createBroadcastChannel({ port: comms[3], name: 'DOWNZIP_ERROR_REPORT' })
    }

}

// This message is here to keep the service worker from getting killed while downloading.
// TODO: Only send tick while actually downloading
const tick = () => {
    Utils.log(`Tock`)
}

const streamSingleFile = async (id, file, task, progTotal) => {
    let progFile = 0
    let reader
    let terminalReported = false
    let cancelled = false

    const reportDone = () => {
        if (!terminalReported) {
            terminalReported = true
            reportProgress(id, file, progFile, progFile, progTotal, true)
        }
    }

    const cancelReader = async reason => {
        cancelled = true
        if (!reader) {
            return
        }

        const activeReader = reader
        reader = null
        try {
            await activeReader.cancel(reason)
        } catch (e) {}
        try {
            activeReader.releaseLock()
        } catch (e) {}
    }

    let progressCounter = 0
    let fileName = String(file.name ?? 'download').replace(/[\u0000-\u001F\u007F]/g, '')

    try {
        reportProgress(id, file, progFile, progFile, progTotal, false)
        const fetchInit = await getFetchInit()
        const response = await fetch(file.downloadUrl, fetchInit)
        let headers = {}

        if (response.ok) {
            reader = response.body.getReader()

            const declaredSize = file.size
            if ((typeof declaredSize === 'number' && Number.isSafeInteger(declaredSize) && declaredSize >= 0) ||
              (typeof declaredSize === 'string' && /^\d+$/.test(declaredSize.trim()))) {
                headers['Content-Length'] = String(declaredSize).trim()
            }
        } else {
            const errorText = (await response.text()) ?? `${response.status} ${response.statusText}`
            reader = new Response(`Error downloading "${fileName}": ${errorText}`).body.getReader()
            fileName = 'download_error.txt'
            task.responseHeaders = { ...(task.responseHeaders ?? {}), ...{ 'Content-Type': 'text/plain' } }
            reportError(id, file, new Error(errorText))
        }

        const fallbackFileName = fileName
          .replace(/[^\x20-\x7E]/g, '_')
          .replace(/["\\]/g, '\\$&')
        const encodedFileName = encodeURIComponent(fileName)
          .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
        headers = {
            ...headers,
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${fallbackFileName}"; filename*=UTF-8''${encodedFileName}`
        }

        const outputStream = new ReadableStream({
            async pull(controller) {
                const activeReader = reader
                try {
                    const {done, value} = await activeReader.read()
                    if (cancelled) {
                        return
                    }
                    if (done) {
                        reportDone()
                        controller.close()
                        reader = null
                        activeReader.releaseLock()
                        return
                    }

                    progFile += value.byteLength
                    controller.enqueue(value)

                    // Limit the number of progress reports to one per one percent of progress.
                    // Too many such reports can get backed up and lag behind the actual progress.
                    if (Math.trunc(progFile / progTotal * 100) > progressCounter) {
                        progressCounter = Math.trunc(progFile / progTotal * 100)
                        reportProgress(id, file, progFile, progFile, progTotal, false)
                    }
                } catch (e) {
                    if (cancelled) {
                        return
                    }
                    reportError(id, file, e)
                    reportDone()
                    await cancelReader(e)
                    controller.error(e)
                }
            },
            async cancel(reason) {
                await cancelReader(reason)
                reportDone()
            }
        })

        return new Response(outputStream, {
            headers: new Headers(Utils.mergeHeaders(headers, task.responseHeaders))
        })
    } catch (e) {
        reportError(id, file, e)
        reportDone()
        await cancelReader(e)
    }
}


// /////////// EVENT HANDLERS /////////// //
self.addEventListener('install', () => {
    Utils.log("Installing worker and skip waiting")
    skipWaiting()
})

self.addEventListener('activate', () => {
    Utils.log("Activating worker and skip waiting")
    skipWaiting()
    self.clients.claim()
})

self.addEventListener('fetch', async (event) => {
    // Get URL and check if it is a download request
    const urlParts = event.request.url.split('/')
    const lastPart = urlParts[urlParts.length - 1]
    if(lastPart.includes('download-')) {
        // Get download id
        const id = lastPart.replace('download-', '')
        Utils.log(`Fetch called for download id: ${id}`)

        // Check if initialized
        if(!zipMap[id]){
            Utils.error(`No zip initialized for id: ${id}`)
            return
        }

        const task = zipMap[id]
        let file = task.files?.[0]
        const progTotal = task.files.reduce((sum, f) => sum + parseInt(f.size, 10), 0)
        if (task.downloadSingleFile) {
            event.respondWith(streamSingleFile(id, file, task, progTotal))
            return
        }

        // Setup progress tracking variables
        let progFile = 0
        let progFileset = 0
        let reader
        let progressCounter = 0

        try {
            // Respond with the zip outputStream
            event.respondWith(new Response(
                zipMap[id].zip.outputStream,
                {headers: new Headers(Utils.mergeHeaders({
                    'Content-Type': 'application/octet-stream; charset=utf-8',
                    'Content-Disposition': `attachment; filename="${zipMap[id].name}.zip"`,
                    'Content-Length': zipMap[id].sizeBig  // This is an approximation, does not take into account the headers
                }, zipMap[id].responseHeaders))}
            ))

            reportProgress(id, file, progFile, progFileset, progTotal, false)

            // Start feeding zip the downloads
            for(let i=0; i<zipMap[id].files.length; i++){
                reader = null
                file = zipMap[id].files[i]

                // Start new file in the zip
                zipMap[id].zip.startFile(file.name)

                progFile = 0

                // Append all the downloaded data 
                const fetchInit = await getFetchInit()

                const response = await fetch(file.downloadUrl, fetchInit)

                if (!response.ok) {
                    reportError(id, file, new Error(`${response.status} ${response.statusText}`))
                }

                reader = response.body.getReader()
                let doneReading = false
                while (!doneReading) {
                    const chunk = await reader.read()
                    const {done, value} = chunk

                    if (done) {
                        // If this stream has finished, return
                        doneReading = true
                    } else {
                        // If not, append data to the zip
                        zipMap[id].zip.appendData(value)
                        progFile += value.length 
                        progFileset += value.length
                    }

                    // Limit the number of progress reports to one per one percent of progress.
                    // Too many such reports can get backed up and lag behind the actual progress.
                    if (doneReading || Math.trunc(progFileset / progTotal * 100) > progressCounter) {
                        progressCounter = Math.trunc(progFileset / progTotal * 100)
                        reportProgress(id, file, progFile, progFileset, progTotal, false)
                    }
                }  
                
                // End file
                zipMap[id].zip.endFile()                    
            }

            // End zip
            zipMap[id].zip.finish()    
        } catch (e) {
            if (reader) {
                reader.cancel()
            }
            if (!zipMap[id]?.zip?.canceled) {
                reportError(id, file, e)
            }
            Utils.error(`Error while piping data into zip: ${e.toString()}`)
        } finally {
            reportProgress(id, file, progFile, progFileset, progTotal, true)
            Utils.log("Done with this zip!")
        }
    } else {
        Utils.log('Fetch called for a non-download. Doing nothing')
    }
})

self.addEventListener('error', (message, url, lineNo) => {
    Utils.log(`Error: ${message} at line number: ${lineNo}. Handling URL ${url}`)
    return true
})

const messageHandlers = {
    'INITIALIZE': initialize,
    'TICK': tick
}
self.addEventListener('message', async (event) => {
    const {data, ports} = event
    const handler = messageHandlers[data.command]
    if(handler){
        await handler(data.data, ports)
    } else {
        Utils.error(`Handler for command does not exist: ${data.command}`)
    }
})