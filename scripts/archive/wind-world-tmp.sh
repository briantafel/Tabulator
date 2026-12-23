# robots.txt of every host, and nothing else
for h in data.geo.admin.ch measurement-data.slf.ch measurement-api.slf.ch dataset.api.hub.geosphere.at www.data.gouv.fr meteofrance.s3.sbg.io.cloud.ovh.net geoservices.buergernetz.bz.it www.dati.lombardia.it www.jma.go.jp www.data.jma.go.jp opendata-download-metobs.smhi.se mesonet.agron.iastate.edu www.ncei.noaa.gov frost.met.no; do
  echo "=== $h"
  curl -sS -m 30 -A "Tabulator/1.0 (forecast archive; low volume)" -o robots.body -w 'HTTP %{http_code} %{content_type}\n' "https://$h/robots.txt" || echo FAILED
  head -c 3000 robots.body 2>/dev/null; echo; rm -f robots.body
  sleep 1
done
