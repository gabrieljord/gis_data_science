import Toybox.Communications;
import Toybox.Lang;
import Toybox.Time;
import Toybox.WatchUi;

const INGEST_URL as String = "https://surveyos.finkegabriel.com/api/garmin-waypoints";
const MAX_SYNC_BATCH as Number = 25;

class SyncMenuDelegate extends WatchUi.Menu2InputDelegate {
    private var _menu as WatchUi.Menu2;
    private var _view as SurveyMarkerView;
    private var _inFlight as Boolean = false;
    private var _pendingAckCount as Number = 0;

    function initialize(menu as WatchUi.Menu2, view as SurveyMarkerView) {
        Menu2InputDelegate.initialize();
        _menu = menu;
        _view = view;
    }

    static function buildMenu(view as SurveyMarkerView) as WatchUi.Menu2 {
        var menu = new WatchUi.Menu2({ :title => "SurveyOS Sync" });
        var count = WaypointStore.getPendingCount();

        menu.addItem(new WatchUi.MenuItem(
            "Push to PWA",
            count.toString() + " pts queued",
            :push_pwa,
            {}
        ));
        menu.addItem(new WatchUi.MenuItem(
            "Status",
            view.getSyncStatus(),
            :export_fit_note,
            {}
        ));
        menu.addItem(new WatchUi.MenuItem(
            "Clear Queue",
            "Delete local pts",
            :clear_queue,
            {}
        ));

        return menu;
    }

    function onSelect(item as WatchUi.MenuItem) as Void {
        var id = item.getId();
        if (id == :push_pwa) {
            pushQueuedPoints();
        } else if (id == :clear_queue) {
            if (_inFlight) {
                return;
            }
            WaypointStore.clearAll();
            _view.setSyncStatus("Cleared");
            updateMenuSubLabels();
        } else if (id == :export_fit_note) {
            updateMenuSubLabels();
        }
    }

    function onBack() as Void {
        WatchUi.popView(WatchUi.SLIDE_IMMEDIATE);
    }

    private function pushQueuedPoints() as Void {
        if (_inFlight) {
            return;
        }

        var batch = WaypointStore.getNextBatch(MAX_SYNC_BATCH);
        if (batch.size() == 0) {
            _view.setSyncStatus("Queue empty");
            updateMenuSubLabels();
            return;
        }

        _inFlight = true;
        _pendingAckCount = batch.size();
        _view.setSyncStatus("Syncing...");
        updateMenuSubLabels();

        var seq = WaypointStore.nextBatchSequence();
        var batchId = Time.now().value().toString() + "-" + seq.toString();

        var payload = {
            "device" => "instinct2_solar",
            "batchId" => batchId,
            "points" => batch as Object
        } as Dictionary<Object, Object>;

        var headers = {
            "Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON
        } as Dictionary<Object, Object>;

        var options = {
            :method => Communications.HTTP_REQUEST_METHOD_POST,
            :headers => headers,
            :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
        };

        Communications.makeWebRequest(
            INGEST_URL,
            payload,
            options,
            method(:onSyncComplete)
        );
    }

    function onSyncComplete(responseCode as Number, data as Dictionary or String or Null) as Void {
        _inFlight = false;

        if (responseCode == 200 || responseCode == 201) {
            WaypointStore.acknowledgeBatch(_pendingAckCount);
            _pendingAckCount = 0;
            var remaining = WaypointStore.getPendingCount();
            if (remaining > 0) {
                _view.setSyncStatus("Sent (" + remaining.toString() + " left)");
            } else {
                _view.setSyncStatus("Synced " + responseCode.toString());
            }
        } else {
            // Preserve all queued points on error (-104, -400, timeout, 5xx, etc.)
            _pendingAckCount = 0;
            _view.setSyncStatus("Err " + responseCode.toString());
        }

        updateMenuSubLabels();
    }

    private function updateMenuSubLabels() as Void {
        var pushIdx = _menu.findItemById(:push_pwa);
        if (pushIdx >= 0) {
            var pushItem = _menu.getItem(pushIdx);
            if (pushItem != null) {
                pushItem.setSubLabel(WaypointStore.getPendingCount().toString() + " pts queued");
            }
        }

        var statusIdx = _menu.findItemById(:export_fit_note);
        if (statusIdx >= 0) {
            var statusItem = _menu.getItem(statusIdx);
            if (statusItem != null) {
                statusItem.setSubLabel(_view.getSyncStatus());
            }
        }

        WatchUi.requestUpdate();
    }
}
