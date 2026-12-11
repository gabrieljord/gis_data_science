import Toybox.Application;
import Toybox.Application.Storage;
import Toybox.Lang;

module WaypointStore {
    const MAX_POINTS_PER_CHUNK as Number = 25;
    const KEY_COUNT as String = "wp_count";
    const KEY_NEXT_ID as String = "wp_next_id";
    const KEY_BATCH_SEQ as String = "wp_batch_seq";
    const KEY_CHUNK_PREFIX as String = "wp_chunk_";

    function chunkKey(index as Number) as String {
        return KEY_CHUNK_PREFIX + index.toString();
    }

    function getIntValue(key as String, fallback as Number) as Number {
        var val = Storage.getValue(key);
        if (val instanceof Number) {
            return val;
        }
        return fallback;
    }

    function objToStr(val as Object?) as String {
        if (val != null) {
            return val.toString();
        }
        return "0";
    }

    function encodePoint(point as Dictionary) as String {
        return objToStr(point["id"]) + "|" +
               objToStr(point["lat"]) + "|" +
               objToStr(point["lon"]) + "|" +
               objToStr(point["alt"]) + "|" +
               objToStr(point["acc"]) + "|" +
               objToStr(point["ts"]);
    }

    function encodeChunk(chunk as Array<Dictionary>) as String {
        var out = "";
        for (var i = 0; i < chunk.size(); i++) {
            if (i > 0) {
                out += "\n";
            }
            out += encodePoint(chunk[i]);
        }
        return out;
    }

    function decodePointLine(line as String) as Dictionary? {
        var parts = [] as Array<String>;
        var rest = line;

        for (var i = 0; i < 5; i++) {
            var sep = rest.find("|");
            if (sep == null) {
                return null;
            }
            var sepIdx = sep as Number;
            var token = rest.substring(0, sepIdx);
            var tail = rest.substring(sepIdx + 1, rest.length());
            if (token == null || tail == null) {
                return null;
            }
            parts.add(token);
            rest = tail;
        }
        parts.add(rest);

        if (parts.size() != 6) {
            return null;
        }

        var id = parts[0].toNumber();
        var lat = parts[1].toDouble();
        var lon = parts[2].toDouble();
        var alt = parts[3].toFloat();
        var acc = parts[4].toNumber();
        var ts = parts[5].toNumber();

        if (id == null || lat == null || lon == null || alt == null || acc == null || ts == null) {
            return null;
        }

        return {
            "id" => id as Number,
            "lat" => lat as Double,
            "lon" => lon as Double,
            "alt" => alt as Float,
            "acc" => acc as Number,
            "ts" => ts as Number
        } as Dictionary;
    }

    function decodeChunk(rawStr as String) as Array<Dictionary> {
        var out = [] as Array<Dictionary>;
        var remaining = rawStr;

        while (remaining.length() > 0) {
            var nl = remaining.find("\n");
            if (nl == null) {
                var lastPt = decodePointLine(remaining);
                if (lastPt != null) {
                    out.add(lastPt);
                }
                break;
            }
            var nlIdx = nl as Number;
            var line = remaining.substring(0, nlIdx);
            if (line != null && line.length() > 0) {
                var pt = decodePointLine(line);
                if (pt != null) {
                    out.add(pt);
                }
            }
            var nextRest = remaining.substring(nlIdx + 1, remaining.length());
            if (nextRest != null) {
                remaining = nextRest;
            } else {
                remaining = "";
            }
        }
        return out;
    }

    function readChunk(index as Number) as Array<Dictionary> {
        var raw = Storage.getValue(chunkKey(index));
        if (raw instanceof String) {
            return decodeChunk(raw);
        }
        var out = [] as Array<Dictionary>;
        if (raw instanceof Array) {
            for (var i = 0; i < raw.size(); i++) {
                var item = raw[i];
                if (item instanceof Dictionary) {
                    out.add(item);
                }
            }
        }
        return out;
    }

    function getPendingCount() as Number {
        var count = getIntValue(KEY_COUNT, 0);
        return (count < 0) ? 0 : count;
    }

    function nextBatchSequence() as Number {
        var seq = getIntValue(KEY_BATCH_SEQ, 1);
        Storage.setValue(KEY_BATCH_SEQ, seq + 1);
        return seq;
    }

    function addPoint(
        lat as Double,
        lon as Double,
        alt as Float or Double,
        acc as Number,
        ts as Number
    ) as Number {
        var count = getPendingCount();
        var nextId = getIntValue(KEY_NEXT_ID, 1);
        var chunkIdx = count / MAX_POINTS_PER_CHUNK;
        var chunk = readChunk(chunkIdx);

        // Guard against full chunk if count metadata ever lags behind chunk contents
        while (chunk.size() >= MAX_POINTS_PER_CHUNK) {
            chunkIdx++;
            chunk = readChunk(chunkIdx);
        }

        var point = {
            "id" => nextId,
            "lat" => lat,
            "lon" => lon,
            "alt" => alt,
            "acc" => acc,
            "ts" => ts
        } as Dictionary;

        chunk.add(point);
        Storage.setValue(chunkKey(chunkIdx), encodeChunk(chunk));
        Storage.setValue(KEY_COUNT, count + 1);
        Storage.setValue(KEY_NEXT_ID, nextId + 1);

        return nextId;
    }

    function getNextBatch(maxCount as Number) as Array<Dictionary> {
        var result = [] as Array<Dictionary>;
        var total = getPendingCount();
        if (total <= 0 || maxCount <= 0) {
            return result;
        }

        var limit = (total < maxCount) ? total : maxCount;
        var numChunks = (total + MAX_POINTS_PER_CHUNK - 1) / MAX_POINTS_PER_CHUNK;

        for (var c = 0; c < numChunks && result.size() < limit; c++) {
            var chunk = readChunk(c);
            for (var i = 0; i < chunk.size() && result.size() < limit; i++) {
                result.add(chunk[i]);
            }
        }
        return result;
    }

    function acknowledgeBatch(count as Number) as Void {
        var total = getPendingCount();
        if (count <= 0 || total <= 0) {
            return;
        }

        var acked = (count < total) ? count : total;
        var oldChunks = (total + MAX_POINTS_PER_CHUNK - 1) / MAX_POINTS_PER_CHUNK;

        if (acked >= total) {
            for (var c = 0; c < oldChunks; c++) {
                Storage.deleteValue(chunkKey(c));
            }
            Storage.setValue(KEY_COUNT, 0);
            return;
        }

        var remaining = [] as Array<Dictionary>;
        var skipped = 0;
        for (var c = 0; c < oldChunks; c++) {
            var chunk = readChunk(c);
            for (var i = 0; i < chunk.size(); i++) {
                if (skipped < acked) {
                    skipped++;
                } else {
                    remaining.add(chunk[i]);
                }
            }
        }

        var newCount = remaining.size();
        var newChunks = (newCount + MAX_POINTS_PER_CHUNK - 1) / MAX_POINTS_PER_CHUNK;
        for (var c = 0; c < newChunks; c++) {
            var startIdx = c * MAX_POINTS_PER_CHUNK;
            var endIdx = startIdx + MAX_POINTS_PER_CHUNK;
            if (endIdx > newCount) {
                endIdx = newCount;
            }
            var outChunk = remaining.slice(startIdx, endIdx);
            Storage.setValue(chunkKey(c), encodeChunk(outChunk));
        }

        for (var c = newChunks; c < oldChunks; c++) {
            Storage.deleteValue(chunkKey(c));
        }
        Storage.setValue(KEY_COUNT, newCount);
    }

    function clearAll() as Void {
        var total = getPendingCount();
        var numChunks = (total + MAX_POINTS_PER_CHUNK - 1) / MAX_POINTS_PER_CHUNK;
        for (var c = 0; c < numChunks; c++) {
            Storage.deleteValue(chunkKey(c));
        }
        Storage.deleteValue(chunkKey(0));
        Storage.setValue(KEY_COUNT, 0);
    }
}
