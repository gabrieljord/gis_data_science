import Toybox.Communications;
import Toybox.Lang;
import Toybox.Time;
import Toybox.WatchUi;

const MAX_SYNC_BATCH as Number = 25;

class SyncCommListener extends Communications.ConnectionListener {
    private var _delegate as SyncMenuDelegate;

    function initialize(delegate as SyncMenuDelegate) {
        Communications.ConnectionListener.initialize();
        _delegate = delegate;
    }

    function onComplete() as Void {
        _delegate.handleTransmitComplete();
    }

    function onError() as Void {
        _delegate.handleTransmitError();
    }
}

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
        _view.setSyncStatus("BLE Sync...");
        updateMenuSubLabels();

        var seq = WaypointStore.nextBatchSequence();
        var batchId = Time.now().value().toString() + "-" + seq.toString();

        var transmitPoints = [] as Array<Communications.TransmitType>;
        for (var i = 0; i < batch.size(); i++) {
            transmitPoints.add(
                batch[i] as Dictionary<Communications.TransmitKeyType, Communications.TransmitType>
            );
        }

        var payload = {
            "device" => "instinct2_solar",
            "batchId" => batchId,
            "points" => transmitPoints
        } as Dictionary<Communications.TransmitKeyType, Communications.TransmitType>;

        try {
            Communications.transmit(
                payload,
                null,
                new SyncCommListener(self)
            );
        } catch (ex) {
            handleTransmitError();
        }
    }

    function handleTransmitComplete() as Void {
        _inFlight = false;
        WaypointStore.acknowledgeBatch(_pendingAckCount);
        _pendingAckCount = 0;

        var remaining = WaypointStore.getPendingCount();
        if (remaining > 0) {
            _view.setSyncStatus("Sent (" + remaining.toString() + " left)");
        } else {
            _view.setSyncStatus("BLE Synced");
        }
        updateMenuSubLabels();
    }

    function handleTransmitError() as Void {
        // Preserve all queued points when BLE companion link fails or phone is disconnected
        _inFlight = false;
        _pendingAckCount = 0;
        _view.setSyncStatus("Err BLE");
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
