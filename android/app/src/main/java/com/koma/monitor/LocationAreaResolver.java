package com.koma.monitor;

import android.content.Context;
import android.location.Address;
import android.location.Geocoder;
import android.location.Location;
import android.os.SystemClock;

import java.io.IOException;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

final class LocationAreaResolver implements AutoCloseable {
    private static final long LOOKUP_TIMEOUT_MS = 1500;
    private static final long RETRY_INTERVAL_MS = TimeUnit.MINUTES.toMillis(5);

    private final Geocoder geocoder;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private Future<String> pending;
    private Location requested;
    private String area = "";
    private long retryAt;

    LocationAreaResolver(Context context) {
        geocoder = new Geocoder(context.getApplicationContext(), Locale.SIMPLIFIED_CHINESE);
    }

    // Called by the service's sync scheduler. A slow provider must not block uploads.
    String resolve(Location location) {
        if (!Geocoder.isPresent()) return "";
        if (pending != null && pending.isDone()) readResult();

        boolean sameCoordinates = requested != null
                && requested.getLatitude() == location.getLatitude()
                && requested.getLongitude() == location.getLongitude();
        if (sameCoordinates && !area.isEmpty()) return area;
        if (pending != null) return "";

        long now = SystemClock.elapsedRealtime();
        if (sameCoordinates && now < retryAt) return "";
        requested = new Location(location);
        area = "";
        retryAt = now + RETRY_INTERVAL_MS;
        double latitude = requested.getLatitude();
        double longitude = requested.getLongitude();
        pending = executor.submit(() -> lookup(latitude, longitude));
        readResult();
        return area;
    }

    private void readResult() {
        try {
            area = pending.get(LOOKUP_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            pending = null;
        } catch (ExecutionException e) {
            pending = null;
        } catch (TimeoutException ignored) {
            // Keep at most one in-flight lookup and reuse its result on the next sync.
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    @SuppressWarnings("deprecation")
    private String lookup(double latitude, double longitude) throws IOException {
        List<Address> addresses = geocoder.getFromLocation(latitude, longitude, 1);
        if (addresses == null || addresses.isEmpty()) return "";

        Address address = addresses.get(0);
        String city = clean(address.getLocality());
        if (city.isEmpty()) city = clean(address.getAdminArea());
        String district = clean(address.getSubLocality());
        if (district.isEmpty()) district = clean(address.getSubAdminArea());
        if (city.isEmpty()) return district;
        return district.isEmpty() || district.equals(city) ? city : city + " · " + district;
    }

    private static String clean(String part) {
        return part == null ? "" : part.trim();
    }

    @Override
    public void close() {
        executor.shutdownNow();
    }
}
