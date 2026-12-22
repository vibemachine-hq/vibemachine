// UI bug hunt VM-2223: a slow link in front of a throwaway master. Every chunk waits <ms> in both directions, in order.
//   node lag.mjs <listen-port> <master-port> <ms>        then open http://127.0.0.1:<listen-port>/…
import net from 'node:net';

const [listen, target, ms] = process.argv.slice(2).map(Number);
const pipe = (from, to) => {
  from.on('data', (d) => setTimeout(() => to.writable && to.write(d), ms));
  from.on('end', () => setTimeout(() => to.end(), ms));
  from.on('error', () => to.destroy());
};
net
  .createServer((client) => {
    const master = net.connect(target, '127.0.0.1');
    pipe(client, master);
    pipe(master, client);
  })
  .listen(listen, '127.0.0.1');
