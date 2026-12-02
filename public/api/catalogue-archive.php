<?php
declare(strict_types=1);
header('Cache-Control: no-store');
$files = glob(dirname(__DIR__) . '/data/catalogue-archive/????/posokanei-????-??-??.zip');
$dates = [];
foreach ($files ?: [] as $file) {
    if (preg_match('~/([0-9]{4})/posokanei-\1-([0-9]{2})-([0-9]{2})\.zip$~D', $file, $m)
        && checkdate((int)$m[2], (int)$m[3], (int)$m[1]) && is_file($file)) {
        $dates[] = "$m[1]-$m[2]-$m[3]";
    }
}
rsort($dates, SORT_STRING);
if (($_GET['format'] ?? '') === 'json') {
    header('Content-Type: application/json');
    echo json_encode($dates);
    exit;
}
$en = ($_GET['lang'] ?? '') === 'en';
$day = $_GET['day'] ?? null;
$missing = $day !== null && !in_array($day, $dates, true);
if ($day !== null && !$missing) {
    $year = substr($day, 0, 4);
    header("Location: ../data/catalogue-archive/$year/posokanei-$day.zip", true, 303);
    exit;
}
if ($missing) http_response_code(404);
$title = $en ? 'Catalogues by date' : 'Κατάλογοι ανά ημέρα';
?>
<!doctype html>
<html lang="<?= $en ? 'en' : 'el' ?>">
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title><?= $title ?> · Καλάθι Τιμών</title>
<style>
*{box-sizing:border-box}body{font:1rem/1.55 system-ui,sans-serif;color:#17362c;background:#f6f8f5;margin:0}main{margin:clamp(1rem,8vh,5rem) auto;max-width:38rem;padding:clamp(1.25rem,6vw,3rem);background:white;border:1px solid #d5e1d9;border-radius:1rem}h1{line-height:1.15;margin:1.6rem 0 .6rem}a{color:#16583e}label{display:block;font-weight:650;margin:1.5rem 0 .4rem}select,button{font:inherit;padding:.55rem .8rem;border:1px solid #70887b;border-radius:.4rem}button{background:#17543d;color:white;cursor:pointer}form div{display:flex;gap:.6rem;flex-wrap:wrap}
</style>
<main>
<a href="../">← <?= $en ? 'Kalathi Timon' : 'Καλάθι Τιμών' ?></a>
<h1><?= $title ?></h1>
<p><?= $en ? 'Choose a recorded day to download the full catalogue as a ZIP containing one JSON file. Dates use Athens time.' : 'Επιλέξτε ημερομηνία καταγραφής για να κατεβάσετε τον πλήρη κατάλογο σε ZIP με ένα αρχείο JSON. Οι ημερομηνίες ακολουθούν την ώρα Ελλάδας.' ?></p>
<?php if ($missing): ?><p role="alert"><?= $en ? 'No catalogue is available for that date.' : 'Δεν υπάρχει κατάλογος για αυτή την ημερομηνία.' ?></p><?php endif; ?>
<?php if ($dates): ?>
<form method="get">
<input type="hidden" name="lang" value="<?= $en ? 'en' : 'el' ?>">
<label for="day"><?= $en ? 'Available dates' : 'Διαθέσιμες ημερομηνίες' ?></label>
<div><select id="day" name="day"><?php foreach ($dates as $date): ?>
<option value="<?= $date ?>"><?= $en ? $date : implode('/', array_reverse(explode('-', $date))) ?></option>
<?php endforeach; ?></select>
<button><?= $en ? 'Download ZIP' : 'Λήψη ZIP' ?></button></div>
</form>
<?php else: ?><p><?= $en ? 'No daily downloads are available yet.' : 'Δεν υπάρχουν ακόμη διαθέσιμοι ημερήσιοι κατάλογοι.' ?></p><?php endif; ?>
</main></html>
