package com.assembleatease.easer;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // In-repo plugins are registered before the bridge starts.
        registerPlugin(EnRouteSharePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
