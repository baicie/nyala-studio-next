/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// A one-shot fault on the disposable loopback fixture only. Pass all traffic through
// unchanged until explicitly armed on an open transaction. Match only the fixed COMMIT
// command, then withhold the server acknowledgement. Never retain or print login data.
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { Transform } from 'node:stream';

const loopback = '127.0.0.1';

export async function startCommitFault(mysql: boolean, fixturePort: number) {
	const sockets = new Set<Socket>();
	// MySQL COM_QUERY or PostgreSQL simple Query, with the driver's exact fixed text.
	const command = Buffer.from(mysql ? '\x07\x00\x00\x00\x03COMMIT' : 'Q\x00\x00\x00\x0bCOMMIT\x00');
	let armed = false;
	let commits = 0;
	let acknowledged = false;
	const server = createServer(client => {
		const database = connect(fixturePort, loopback);
		const close = () => {
			client.destroy();
			database.destroy();
			sockets.delete(client);
			sockets.delete(database);
		};
		for (const socket of [client, database]) {
			sockets.add(socket);
			socket.on('error', close);
			// A PostgreSQL CancelRequest ends its short connection immediately.
			// On normal EOF, let pipe flush the peer's pending writes, even if
			// it is still connecting. Only a fault or error aborts both sockets.
			socket.once('close', () => sockets.delete(socket));
		}

		let matched = 0;
		let dropping = false;
		client.pipe(new Transform({
			transform(chunk: Buffer, _encoding, done) {
				if (armed) {
					for (const byte of chunk) {
						matched = byte === command[matched] ? matched + 1 : Number(byte === command[0]);
						if (matched === command.length) {
							matched = 0;
							dropping = ++commits === 1;
						}
					}
				}
				done(null, chunk);
			}
		})).pipe(database);
		let reply = Buffer.alloc(0);
		database.pipe(new Transform({
			transform(chunk: Buffer, _encoding, done) {
				if (!dropping) {
					done(null, chunk);
					return;
				}
				reply = Buffer.concat([reply, chunk.subarray(0, 12)]);
				if (reply.length >= (mysql ? 5 : 12)) {
					// MySQL OK packet (sequence 1), or PostgreSQL CommandComplete.
					acknowledged = mysql
						? reply[3] === 1 && reply[4] === 0
						: reply.subarray(0, 12).equals(Buffer.from('C\x00\x00\x00\x0bCOMMIT\x00'));
					close();
				}
				done();
			}
		})).pipe(client);
	});
	server.listen(0, loopback);
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') {
		server.close();
		throw new Error('The loopback fixture is not listening');
	}
	const disconnect = () => {
		for (const socket of sockets) {
			socket.destroy();
		}
	};
	return {
		disconnect,
		port: String(address.port),
		arm() { armed = true; },
		get commits() { return commits; },
		get acknowledged() { return acknowledged; },
		close() {
			server.close();
			disconnect();
		},
	};
}
