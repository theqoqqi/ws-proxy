import dotenv from 'dotenv';
import WebSocket, {RawData, WebSocketServer} from 'ws';
import {IncomingMessage} from 'http';

dotenv.config();

const port = process.env.PORT ? parseInt(process.env.PORT) : 8080;
const targetWsUrl = process.env.TARGET_WS_URL;

if (!targetWsUrl) {
    console.error('Error: TARGET_WS_URL is not defined in .env file.');
    process.exit(1);
}

const wss = new WebSocketServer({ port });

console.log(`[Proxy] WebSocket proxy server is running on ws://localhost:${port}`);
console.log(`[Proxy] Forwarding connections to ${targetWsUrl}`);

let connectionCounter = 0;

wss.on('connection', (wsClient: WebSocket, req: IncomingMessage) => {
    const connectionId = ++connectionCounter;
    const clientIp = req.socket.remoteAddress;
    console.log(`[Proxy][#${connectionId}] Client connected from ${clientIp}`);

    // Определяем subprotocols, если они переданы
    const protocols = wsClient.protocol ? [wsClient.protocol] : undefined;

    // Парсим входящий URL и объединяем его с TARGET_WS_URL для проброса путей и query-параметров Socket.io
    const clientUrl = new URL(req.url || '', 'http://localhost');
    const targetUrl = new URL(targetWsUrl);
    targetUrl.pathname = clientUrl.pathname;
    targetUrl.search = clientUrl.search;
    const finalTargetUrl = targetUrl.toString();

    console.log(`[Proxy][#${connectionId}] Connecting to target: ${finalTargetUrl}`);

    // Фильтруем служебные заголовки, оставляя стандартные (user-agent, cookie, и т.д.)
    const headersToIgnore = new Set([
        'host',
        'upgrade',
        'connection',
        'sec-websocket-key',
        'sec-websocket-version',
        'sec-websocket-extensions',
        'sec-websocket-protocol'
    ]);

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
        if (!headersToIgnore.has(key.toLowerCase()) && typeof value === 'string') {
            headers[key] = value;
        }
    }

    // Динамически вычисляем Origin на основе TARGET_WS_URL, чтобы обойти CORS/Origin проверку целевого сервера
    headers['origin'] = targetUrl.protocol === 'wss:' ? `https://${targetUrl.host}` : `http://${targetUrl.host}`;

    // Инициализируем соединение с целевым сервером с проксированием заголовков и подменой Origin
    const wsTarget = new WebSocket(finalTargetUrl, protocols, { headers });

    // Очередь сообщений для буферизации данных от клиента,
    // пока соединение с целевым сервером еще не открылось
    const clientMessageQueue: Array<{ data: RawData; isBinary: boolean }> = [];
    let isTargetOpen = false;

    // Обработка входящих сообщений от клиента
    wsClient.on('message', (data: RawData, isBinary: boolean) => {
        console.log(`[Proxy][#${connectionId}] Client -> Target (${data.toString().length} chars/bytes, binary: ${isBinary})`);
        if (isTargetOpen) {
            if (wsTarget.readyState === WebSocket.OPEN) {
                wsTarget.send(data, { binary: isBinary });
            }
        } else {
            console.log(`[Proxy][#${connectionId}] Queuing client message, target not open yet`);
            clientMessageQueue.push({ data, isBinary });
        }
    });

    // Пересылка Ping/Pong от клиента к таргету
    wsClient.on('ping', (data: Buffer) => {
        console.log(`[Proxy][#${connectionId}] Client -> Target (PING, ${data.length} bytes)`);
        if (wsTarget.readyState === WebSocket.OPEN) {
            wsTarget.ping(data);
        }
    });

    wsClient.on('pong', (data: Buffer) => {
        console.log(`[Proxy][#${connectionId}] Client -> Target (PONG, ${data.length} bytes)`);
        if (wsTarget.readyState === WebSocket.OPEN) {
            wsTarget.pong(data);
        }
    });

    // Обработка сообщений от целевого сервера
    wsTarget.on('open', () => {
        console.log(`[Proxy][#${connectionId}] Connection established with target server`);
        isTargetOpen = true;

        // Отправляем буферизованные сообщения
        while (clientMessageQueue.length > 0) {
            const msg = clientMessageQueue.shift();
            if (msg && wsTarget.readyState === WebSocket.OPEN) {
                wsTarget.send(msg.data, { binary: msg.isBinary });
            }
        }
    });

    wsTarget.on('message', (data: RawData, isBinary: boolean) => {
        console.log(`[Proxy][#${connectionId}] Target -> Client (${data.toString().length} chars/bytes, binary: ${isBinary})`);
        if (wsClient.readyState === WebSocket.OPEN) {
            wsClient.send(data, { binary: isBinary });
        }
    });

    // Пересылка Ping/Pong от таргета клиенту
    wsTarget.on('ping', (data: Buffer) => {
        console.log(`[Proxy][#${connectionId}] Target -> Client (PING, ${data.length} bytes)`);
        if (wsClient.readyState === WebSocket.OPEN) {
            wsClient.ping(data);
        }
    });

    wsTarget.on('pong', (data: Buffer) => {
        console.log(`[Proxy][#${connectionId}] Target -> Client (PONG, ${data.length} bytes)`);
        if (wsClient.readyState === WebSocket.OPEN) {
            wsClient.pong(data);
        }
    });

    // Закрытие соединений
    const cleanup = (code: number, reason: string, initiator: 'client' | 'target') => {
        console.log(`[Proxy][#${connectionId}] Connection closed by ${initiator}. Code: ${code}, Reason: ${reason}`);

        if (initiator === 'client') {
            if (wsTarget.readyState !== WebSocket.CLOSED && wsTarget.readyState !== WebSocket.CLOSING) {
                wsTarget.close(code, reason);
            }
        } else {
            if (wsClient.readyState !== WebSocket.CLOSED && wsClient.readyState !== WebSocket.CLOSING) {
                wsClient.close(code, reason);
            }
        }
    };

    wsClient.on('close', (code: number, reason: Buffer) => {
        cleanup(code, reason.toString(), 'client');
    });

    wsTarget.on('close', (code: number, reason: Buffer) => {
        cleanup(code, reason.toString(), 'target');
    });

    // Ошибки
    wsClient.on('error', (err: Error) => {
        console.error(`[Proxy][#${connectionId}] Client socket error:`, err);
        if (wsTarget.readyState !== WebSocket.CLOSED && wsTarget.readyState !== WebSocket.CLOSING) {
            wsTarget.close(1011, 'Internal error on client connection');
        }
    });

    wsTarget.on('error', (err: Error) => {
        console.error(`[Proxy][#${connectionId}] Target socket error:`, err);
        if (wsClient.readyState === WebSocket.OPEN) {
            wsClient.close(1011, 'Failed to connect to target server');
        }
    });
});
