const url = require('url')
const https = require('https')
const dgram = require('dgram')

const {CONTENT_TYPE, BASIC_USERNAME, BASIC_PASSWORD} = process.env
const portMapping = {}

console.log('UDP proxy starting; content type:', CONTENT_TYPE || 'application/octet-stream')

// ATrack's binary UDP keep-alive is already an ACK-shaped 12-byte frame.
// Reply locally and keep it out of the Losant webhook stream.
function isATrackKeepAlive(msg) {
    return msg.length === 12 && msg[0] === 0xFE && msg[1] === 0x02
}

// ATrack binary @P position frames have Prefix, CRC, Length, Sequence ID,
// Unit ID, then report data. The server ACK is FE02 + Unit ID + Sequence ID.
function buildATrackPositionAck(msg) {
    if (msg.length < 16 ||
        msg[0] !== 0x40 ||
        msg[1] !== 0x50 ||
        msg[2] === 0x2C) {
        return null
    }

    const declaredLength = msg.readUInt16BE(4)
    if (declaredLength + 6 !== msg.length) {
        return null
    }

    return Buffer.concat([
        Buffer.from([0xFE, 0x02]),
        msg.slice(8, 16),
        msg.slice(6, 8)
    ])
}

// grab port mapping from env vars
Object.keys(process.env).forEach((name) => {
    if (name.startsWith('PORT_MAP_')) {
        portMapping[name.substr(9)] = process.env[name]
    }
})

if (Object.keys(portMapping).length === 0) {
    console.log('No port mappings found, shutting down')
}

// loop over port mapping and bind to the port
Object.keys(portMapping).forEach((port) => {

    // create the udp server
    const server = dgram.createSocket('udp4')

    // listen for incoming messages
    server.on('message', (msg, rinfo) => {

        console.log('%s INBOUND (%s:%s) %s', port, rinfo.address, rinfo.port, msg.toString('hex'))

        if (port === '9002' && isATrackKeepAlive(msg)) {
            console.log('%s KEEPALIVE_LOCAL_ACK (%s:%s)', port, rinfo.address, rinfo.port)
            server.send(msg, rinfo.port, rinfo.address, (err) => {
                if (err) {
                    console.log('%s ERROR %s', port, err.message)
                }
            })
            return
        }

        // build https client request
        const clientUrl = url.parse(portMapping[port])
        const clientOptions = Object.assign({}, clientUrl, {
            method: 'POST',
            headers: {
                'Content-Type': CONTENT_TYPE || 'application/octet-stream'
            }
        })

        // add basic auth if applicable
        if (BASIC_USERNAME) {
            clientOptions.headers.Authorization = 'Basic ' + Buffer.from(BASIC_USERNAME + ':' + BASIC_PASSWORD).toString('base64')
        }

        const payload = {
            "data": msg
        }

        // Handle the webhook response. Only acknowledge an ATrack position after
        // Losant has accepted it, so rejected reports remain eligible for retry.
        const clientReq = https.request(clientOptions, (clientRes) => {
            console.log('%s RESP (%s:%s) %s', port, rinfo.address, rinfo.port, clientRes.statusCode)
            let data = ''
            clientRes
                .on('data', (chunk) => {
                    data += chunk
                })
                .on('end', () => {
                    if (clientRes.statusCode !== 200) {
                        return
                    }

                    const atrackAck = port === '9002' ? buildATrackPositionAck(msg) : null
                    const buffer = atrackAck || Buffer.from(data, 'hex')
                    console.log('%s OUTBOUND (%s:%s) %s', port, rinfo.address, rinfo.port, buffer.toString('hex'))
                    server.send(buffer, rinfo.port, rinfo.address, (err) => {
                        if (err) {
                            console.log('%s ERROR %s', port, err.message)
                        }
                    })
                })
        })

        // write the message to the client
        clientReq.write(JSON.stringify(payload))
        clientReq.end()
    })

    // listen for server ready
    server.on('listening', () => {
        console.log('FORWARDING port %s to %s', port, portMapping[port])
    })

    // bind udp server to port
    server.bind(port)

})
