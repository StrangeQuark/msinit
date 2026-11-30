import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import fs from 'fs/promises'
import { once } from 'node:events'
import JSZip from 'jszip'
import app from '../server.js'

const requestBody = {
    repositories: [{ repo: "authservice", branch: "main" }],
    projectGroup: "com.example",
    javaVersion: "21",
    OS: "linux",
    CICD: "none"
}

async function startDownloadTest(t, handler) {
    const upstream = http.createServer(handler).listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const paths = []

    t.mock.method(https, 'request', (url, options) => {
        const source = new URL(url)
        assert.equal(source.hostname, "github.com")
        paths.push(source.pathname)
        return http.request('http://127.0.0.1:' + upstream.address().port + source.pathname, options)
    })

    t.after(async () => {
        server.closeAllConnections()
        upstream.closeAllConnections()
        await Promise.all([
            new Promise(resolve => server.close(resolve)),
            new Promise(resolve => upstream.close(resolve))
        ])
    })

    return {
        paths,
        download: (body = requestBody) => fetch('http://127.0.0.1:' + server.address().port + '/batch-download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
    }
}

async function repositoryArchive(repo = "authservice") {
    const zip = new JSZip()
    zip.file(repo + "-main/pom.xml", "com.strangequark <java.version>21</java.version>")
    zip.file(repo + "-main/.env.example", "POSTGRES_PASSWORD=change-me\nENCRYPTION_KEY=change-me\n")
    zip.file(repo + "-main/sample.bin", Buffer.from([0, 255, 254, 128]))
    return zip.generateAsync({ type: "nodebuffer" })
}

test("preserves upstream HTTP error statuses and Retry-After", async t => {
    for(const status of [400, 401, 403, 404, 429, 500, 503, 504]) {
        await t.test(String(status), async t => {
            const fixture = await startDownloadTest(t, (req, res) => {
                res.writeHead(status, { 'Retry-After': '30' })
                res.end("private upstream response")
            })

            const response = await fixture.download()

            assert.equal(response.status, status)
            assert.equal(response.headers.get("Retry-After"), "30")
            assert.equal(await response.text(), "Failed to download repository: authservice")
            assert.equal(response.headers.get("Content-Disposition"), null)
            assert.ok(!response.headers.get("Content-Type").includes("application/zip"))
        })
    }
})

test("does not return a partial ZIP when a later repository fails", async t => {
    const archive = await repositoryArchive()
    const fixture = await startDownloadTest(t, (req, res) => {
        if(req.url.includes("/authservice/")) {
            res.end(archive)
            return
        }

        res.writeHead(503)
        res.end("Unavailable")
    })
    const response = await fixture.download({
        ...requestBody,
        repositories: [
            { repo: "authservice", branch: "main" },
            { repo: "emailservice", branch: "main" },
            { repo: "fileservice", branch: "main" }
        ]
    })

    assert.equal(response.status, 503)
    assert.equal(await response.text(), "Failed to download repository: emailservice")
    assert.equal(response.headers.get("Content-Disposition"), null)
    assert.equal(fixture.paths.length, 2)
})

test("returns 503 for repository connection failures", async t => {
    const fixture = await startDownloadTest(t, req => req.socket.destroy())
    const response = await fixture.download()

    assert.equal(response.status, 503)
    assert.equal(await response.text(), "Repository download unavailable: authservice")
})

test("returns 502 for an invalid upstream ZIP", async t => {
    const fixture = await startDownloadTest(t, (req, res) => res.end("not a ZIP"))
    const response = await fixture.download()

    assert.equal(response.status, 502)
    assert.equal(await response.text(), "Invalid repository archive: authservice")
})

test("returns 502 when an archive entry cannot be read", async t => {
    const archive = await repositoryArchive()
    const fixture = await startDownloadTest(t, (req, res) => res.end(archive))
    t.mock.method(JSZip, 'loadAsync', async () => ({
        files: {
            "authservice-main/pom.xml": {
                dir: false,
                async: async () => { throw new Error("private archive failure") }
            }
        }
    }))

    const response = await fixture.download()

    assert.equal(response.status, 502)
    assert.equal(await response.text(), "Failed to read repository archive: authservice")
})

test("returns 500 instead of skipping a file that fails processing", async t => {
    const archive = await repositoryArchive()
    const fixture = await startDownloadTest(t, (req, res) => res.end(archive))
    const originalFile = JSZip.prototype.file
    t.mock.method(JSZip.prototype, 'file', function(...args) {
        if(args.length === 2 && args[0].endsWith("/pom.xml"))
            throw new Error("private processing failure")
        return originalFile.apply(this, args)
    })

    const response = await fixture.download()

    assert.equal(response.status, 500)
    assert.equal(await response.text(), "Failed to process repository files")
})

test("returns 500 when ZIP generation fails", async t => {
    const archive = await repositoryArchive()
    const fixture = await startDownloadTest(t, (req, res) => res.end(archive))
    t.mock.method(JSZip.prototype, 'generateAsync', async () => { throw new Error("private ZIP failure") })

    const response = await fixture.download()

    assert.equal(response.status, 500)
    assert.equal(await response.text(), "Failed to generate ZIP file.")
})

test("returns 500 for unexpected internal failures", async t => {
    const fixture = await startDownloadTest(t, (req, res) => res.end())
    t.mock.method(fs, 'readFile', async () => { throw new Error("private filesystem path") })

    const response = await fixture.download()

    assert.equal(response.status, 500)
    assert.equal(await response.text(), "Internal Server Error")
    assert.equal(fixture.paths.length, 0)
})

test("rejects invalid repository entries before fetching", async t => {
    const fixture = await startDownloadTest(t, (req, res) => res.end())
    for(const repositories of [[null], [{}], [{ repo: "authservice" }], [{ repo: "", branch: "main" }], [{ repo: "authservice", branch: " " }]]) {
        const response = await fixture.download({ ...requestBody, repositories })
        assert.equal(response.status, 400)
        assert.equal(await response.text(), "Each repository must include a name and branch")
    }
    assert.equal(fixture.paths.length, 0)
})

test("successful downloads retain configuration, source changes, and binary bytes", async t => {
    const archive = await repositoryArchive()
    const fixture = await startDownloadTest(t, (req, res) => res.end(archive))
    const response = await fixture.download()

    assert.equal(response.status, 200)
    assert.match(response.headers.get("Content-Type"), /application\/zip/)
    assert.equal(response.headers.get("Cache-Control"), "no-store")
    const zip = await JSZip.loadAsync(await response.arrayBuffer())
    assert.ok(zip.file("launch_script.sh"))
    assert.equal(await zip.file("authservice-main/pom.xml").async("text"), "com.example <java.version>21</java.version>")
    const env = await zip.file("authservice-main/.env").async("text")
    assert.match(env, /^# Generated by MSINIT\. Do not commit this file\.$/m)
    assert.doesNotMatch(env, /POSTGRES_PASSWORD=change-me/)
    assert.deepEqual(await zip.file("authservice-main/sample.bin").async("nodebuffer"), Buffer.from([0, 255, 254, 128]))
})
