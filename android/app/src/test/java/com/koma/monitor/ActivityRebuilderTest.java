package com.koma.monitor;

import java.time.LocalDate;
import java.time.ZoneId;
import java.util.List;
import java.util.TimeZone;

import static com.koma.monitor.ActivityRebuilder.*;

public final class ActivityRebuilderTest {
    private static RawEvent event(long time, int type, String pkg) {
        return new RawEvent(time, type, pkg, pkg);
    }

    private static void check(boolean ok, String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static void segment(Result result, int index, long start, long end) {
        AppSegment s = result.segments.get(index);
        check(s.startUtcMs == start && s.endUtcMs == end && s.packageName.equals("a"),
                "segment " + index + " was " + s.startUtcMs + ".." + s.endUtcMs);
    }

    public static void main(String[] args) {
        TimeZone.setDefault(TimeZone.getTimeZone("Asia/Shanghai"));
        long day = LocalDate.of(2026,12,21).atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli();
        Result r = rebuild(List.of(event(day-3000,RESUMED,"a"), event(day+4000,PAUSED,"a")),
                day-86_400_000,day+60_000,false);
        check(r.segments.size()==2,"midnight split");
        segment(r,0,day-3000,day);
        segment(r,1,day,day+4000);
        System.out.println("PASS cross-day backfill and short midnight fragments");

        r = rebuild(List.of(event(0,RESUMED,"a"),event(6000,LOCKED,""),event(6500,RESUMED,"b"),
                event(8000,UNLOCKED,""),event(9000,RESUMED,"a"),event(16000,SCREEN_OFF,"")),0,30000,true);
        check(r.segments.size()==2 && r.open==null,"lock barrier");
        segment(r,0,0,6000);
        segment(r,1,9000,16000);
        r = rebuild(List.of(event(0,LOCKED,""),event(1000,RESUMED,"a"),
                event(7000,UNLOCKED,"")),0,13000,true);
        segment(r,0,7000,13000);
        System.out.println("PASS lock and screen-off boundaries");

        RawEvent start = event(1000,RESUMED,"a");
        r = rebuild(List.of(start,start,event(2000,RESUMED,"a"),event(4000,PAUSED,"b")),0,7000,true);
        check(r.segments.size()==1 && r.open==start,"duplicate foreground");
        segment(r,0,1000,7000);
        System.out.println("PASS duplicate events and unmatched pause");

        r = rebuild(List.of(event(0,RESUMED,"a"),event(5000,PAUSED,"a"),event(6000,RESUMED,"b"),
                event(10999,PAUSED,"b"),event(15000,RESUMED,"a"),event(21000,PAUSED,"a"),
                event(31001,RESUMED,"a")),0,38000,true);
        check(r.segments.size()==2,"filter and gap");
        segment(r,0,0,21000);
        segment(r,1,31001,38000);
        System.out.println("PASS 5s filter and 10s merge limit");

        RawEvent unlock = event(7000,UNLOCKED,"");
        r = rebuild(List.of(event(0,LOCKED,""),event(1000,RESUMED,"a"),unlock,unlock,
                event(12000,UNLOCKED,""),event(13000,LOCKED,"")),7000,12000,true);
        check(r.segments.size()==1 && r.open!=null && r.open.label.equals("a"),"active app after unlock");
        segment(r,0,7000,12000);
        System.out.println("PASS duplicate unlocks and foreground at scan boundary");

        r = rebuild(List.of(start),3000,9000,true);
        segment(r,0,3000,9000);
        check(rebuild(List.of(start),3000,9000,false).segments.isEmpty(),"inactive tail");
        System.out.println("PASS scan overlap and inactive tail");
    }
}