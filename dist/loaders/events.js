"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadEvents = loadEvents;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const logger_mixed_1 = require("../util/log/logger.mixed");
async function loadEvents(client) {
    const eventsPath = node_path_1.default.join(__dirname, "../events");
    const files = node_fs_1.default.readdirSync(eventsPath);
    for (const file of files) {
        const filePath = node_path_1.default.join(eventsPath, file);
        const event = await Promise.resolve(`${filePath}`).then(s => __importStar(require(s)));
        const { name, once } = event.default;
        // Event handlers are async; a rejection would otherwise surface as an unhandled rejection
        // with no hint of which event produced it.
        const handler = (...args) => {
            Promise.resolve()
                .then(() => event.default.execute(...args))
                .catch((error) => {
                const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
                logger_mixed_1.logger.error(`[event:${name}] ${message}`);
            });
        };
        if (once) {
            client.once(name, handler);
        }
        else {
            client.on(name, handler);
        }
    }
    console.log(`Loaded ${files.length} events.`);
}
