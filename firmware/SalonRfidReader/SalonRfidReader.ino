#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ESPmDNS.h>
#include <SPI.h>
#include <MFRC522.h>

#if __has_include("secrets.h")
#include "secrets.h"
#else
#include "secrets.example.h"
#endif

#define FIRMWARE_VERSION "2.2 supabase-rpc+LAN"

const String lanApiBaseUrl = String("http://") + SALON_PC_HOST + SALON_API_PATH;
const String onlineApiBaseUrl = String(ONLINE_API_BASE_URL);
bool mdnsStarted = false;

bool hasOnlineApi() {
  return onlineApiBaseUrl.length() > 0 && !onlineApiBaseUrl.startsWith("https://YOUR_") && onlineApiBaseUrl.indexOf("YOUR_") < 0;
}

bool isSupabaseRpc(const String &url) {
  return url.indexOf("/rest/v1/rpc/") >= 0;
}

int extractJsonIntField(const String &json, const char *fieldKey, int fallbackValue) {
  const int keyIdx = json.indexOf(fieldKey);
  if (keyIdx < 0) return fallbackValue;
  int i = keyIdx + strlen(fieldKey);
  const int len = json.length();
  while (i < len && (json[i] == ' ' || json[i] == '\t' || json[i] == '\r' || json[i] == '\n')) {
    i++;
  }
  if (i >= len || json[i] < '0' || json[i] > '9') return fallbackValue;
  int val = 0;
  while (i < len && json[i] >= '0' && json[i] <= '9') {
    val = val * 10 + (json[i] - '0');
    i++;
  }
  return val;
}

bool jsonHasTrueField(const String &json, const char *key) {
  return json.indexOf(String("\"") + key + "\":true") >= 0
      || json.indexOf(String("\"") + key + "\": true") >= 0;
}

String activeApiBaseUrl = hasOnlineApi() ? onlineApiBaseUrl : lanApiBaseUrl;
String lastProbeUrl;

// Uses TLS for https:// URLs (online host) and plain HTTP for LAN URLs.
bool beginHttp(HTTPClient &http, WiFiClient &plain, WiFiClientSecure &secure, const String &url) {
  if (url.startsWith("https://")) {
    secure.setInsecure();
    return http.begin(secure, url);
  }
  return !hasOnlineApi() && http.begin(plain, url);
}

String apiHealthUrl(const String &baseUrl) {
  return baseUrl + "?route=health";
}

String apiScanUrl() {
  return activeApiBaseUrl + "?route=rfid/scan";
}

String apiStatusUrl() {
  return activeApiBaseUrl + "?route=rfid/status";
}

constexpr uint8_t RFID_SS_PIN = 5;
constexpr uint8_t RFID_RST_PIN = 22;
constexpr uint8_t RFID_SCK_PIN = 18;
constexpr uint8_t RFID_MISO_PIN = 19;
constexpr uint8_t RFID_MOSI_PIN = 23;
constexpr uint8_t BUZZER_PIN = 21; // Passive buzzer (+ to D21, - to GND)
constexpr unsigned long WIFI_CONNECT_TIMEOUT_MS = 20000;
constexpr unsigned long RFID_RETRY_INTERVAL_MS = 5000;
constexpr unsigned long DIAGNOSTIC_INTERVAL_MS = 10000;

MFRC522 reader(RFID_SS_PIN, RFID_RST_PIN);
String lastCardUid;
unsigned long lastScanAt = 0;
unsigned long lastReaderRetryAt = 0;
unsigned long lastDiagnosticAt = 0;

bool readerReady = false;
byte readerVersion = 0x00;
byte readerTxControl = 0x00;
bool apiHealthy = false;
int lastApiStatus = 0;
String lastApiDetail = "Not checked yet";

void playTone(uint16_t freqHz, uint16_t durationMs, uint16_t pauseMs = 0) {
  ledcWriteTone(BUZZER_PIN, freqHz);
  delay(durationMs);
  ledcWriteTone(BUZZER_PIN, 0);
  if (pauseMs > 0) delay(pauseMs);
}

void beepReady() {
  Serial.println("[BUZZER] Playing startup chime on D21 (2700->3300->4000 Hz)...");
  playTone(2700, 140, 40);
  playTone(3300, 140, 40);
  playTone(4000, 220);
}

void beepRegistered() {
  // Already registered client: crisp 2-note rising chime ("Ding-DING!")
  playTone(2700, 120, 50);
  playTone(3800, 220);
}

void beepAutoRegistered() {
  // Brand-new card auto-registered on first tap: 3-note rising chime
  playTone(2400, 100, 45);
  playTone(3100, 100, 45);
  playTone(3900, 240);
}

void beepUnregistered() {
  // Unregistered or deactivated card: distinct descending 2-tone reject ("BEEP-boooop")
  playTone(2400, 160, 50);
  playTone(1500, 340);
}

void beepError() {
  // Network / API / read error: 3 rapid short beeps
  for (uint8_t i = 0; i < 3; i++) {
    playTone(2000, 90, i < 2 ? 60 : 0);
  }
}

String cardUidToHex(const MFRC522::Uid &uid) {
  String value;
  value.reserve(uid.size * 2);
  for (byte index = 0; index < uid.size; index++) {
    if (uid.uidByte[index] < 0x10) value += '0';
    value += String(uid.uidByte[index], HEX);
  }
  value.toUpperCase();
  return value;
}

bool initRfidReader() {
  SPI.begin(RFID_SCK_PIN, RFID_MISO_PIN, RFID_MOSI_PIN, RFID_SS_PIN);
  reader.PCD_Init();
  delay(50);

  readerVersion = reader.PCD_ReadRegister(reader.VersionReg);
  if (readerVersion == 0x00 || readerVersion == 0xFF) {
    readerReady = false;
    readerTxControl = 0x00;
    return false;
  }

  reader.PCD_AntennaOn();
  reader.PCD_SetAntennaGain(reader.RxGain_max);
  readerTxControl = reader.PCD_ReadRegister(reader.TxControlReg);
  readerReady = true;
  return true;
}

bool connectToWifi() {
  if (WiFi.status() == WL_CONNECTED) return true;

  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.disconnect(false, false);
  delay(100);

  Serial.printf("Connecting to Wi-Fi \"%s\"", WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  const unsigned long startedAt = millis();
  while (WiFi.status() != WL_CONNECTED &&
         millis() - startedAt < WIFI_CONNECT_TIMEOUT_MS) {
    delay(400);
    Serial.print('.');
  }
  Serial.println();
  return WiFi.status() == WL_CONNECTED;
}

bool probeApiBase(const String &candidateBase, uint16_t timeoutMs) {
  WiFiClient client;
  WiFiClientSecure secureClient;
  HTTPClient http;
  http.setTimeout(timeoutMs);
  http.setReuse(false);

  lastProbeUrl = candidateBase;
  http.setConnectTimeout(timeoutMs);
  const bool useRpc = isSupabaseRpc(candidateBase);
  const String healthUrl = useRpc ? candidateBase : apiHealthUrl(candidateBase);
  if (!beginHttp(http, client, secureClient, healthUrl)) {
    lastApiStatus = -1;
    lastApiDetail = "Check API URL and TLS connection for HTTPS";
    return false;
  }

  if (useRpc) {
    http.addHeader("Content-Type", "application/json");
    http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
    lastApiStatus = http.POST("{\"p_route\":\"health\",\"p_method\":\"GET\"}");
  } else {
    lastApiStatus = http.GET();
  }
  const String payload = lastApiStatus > 0 ? http.getString() : "";
  if (lastApiStatus == 200 && payload.indexOf("Jen's Salon API") >= 0) {
    activeApiBaseUrl = candidateBase;
    apiHealthy = true;
    lastApiDetail = payload;
    http.end();
    return true;
  }

  if (lastApiStatus > 0) {
    lastApiDetail = "HTTP " + String(lastApiStatus) + " -> " + payload;
  } else {
    lastApiDetail = "HTTP " + String(lastApiStatus) + " (" + http.errorToString(lastApiStatus) + ")";
  }
  http.end();
  return false;
}

bool checkApiHealth() {
  if (WiFi.status() != WL_CONNECTED) {
    apiHealthy = false;
    lastApiStatus = 0;
    lastApiDetail = "Wi-Fi not connected";
    return false;
  }

  // 0. Online (internet) database/API first, so the public website and ESP32 share one database
  if (hasOnlineApi()) {
    apiHealthy = probeApiBase(onlineApiBaseUrl, 8000);
    return apiHealthy;
  }

  // 1. Try active LAN API URL
  if (probeApiBase(activeApiBaseUrl, 4000)) {
    return true;
  }

  // 2. Fallback to mDNS hostname resolution in case hotspot reassigned the PC IP
  if (strlen(SALON_PC_MDNS) > 0 && strcmp(SALON_PC_MDNS, "YOUR_SALON_PC_HOSTNAME") != 0) {
    if (!mdnsStarted) {
      mdnsStarted = MDNS.begin("jen-salon-rfid");
    }
    if (mdnsStarted) {
      IPAddress mdnsIp = MDNS.queryHost(SALON_PC_MDNS, 2000);
      if (mdnsIp != IPAddress(0, 0, 0, 0)) {
        const String mdnsBase = "http://" + mdnsIp.toString() + SALON_API_PATH;
        if (probeApiBase(mdnsBase, 2500)) {
          Serial.printf("[API DISCOVERY] Found via mDNS -> %s\n", activeApiBaseUrl.c_str());
          return true;
        }
      }
    }
  }

  // 3. Fallback to subnet scan (configured last octet first, then .2 through .12)
  const IPAddress localIp = WiFi.localIP();
  const String prefix = String(localIp[0]) + "." + String(localIp[1]) + "." + String(localIp[2]) + ".";
  IPAddress configuredIp;
  const int preferredOctet = configuredIp.fromString(SALON_PC_HOST) ? configuredIp[3] : 4;

  if (preferredOctet > 1 && preferredOctet != localIp[3]) {
    const String preferredBase = "http://" + prefix + String(preferredOctet) + SALON_API_PATH;
    if (preferredBase != activeApiBaseUrl && probeApiBase(preferredBase, 1200)) {
      Serial.printf("[API DISCOVERY] Found via subnet (.%d) -> %s\n", preferredOctet, activeApiBaseUrl.c_str());
      return true;
    }
  }

  for (int octet = 2; octet <= 12; octet++) {
    if (octet == localIp[3] || octet == preferredOctet) continue;
    const String candidateBase = "http://" + prefix + String(octet) + SALON_API_PATH;
    if (probeApiBase(candidateBase, 1200)) {
      Serial.printf("[API DISCOVERY] Found via subnet (.%d) -> %s\n", octet, activeApiBaseUrl.c_str());
      return true;
    }
  }

  apiHealthy = false;
  return false;
}

void sendDeviceHeartbeat() {
  if (!apiHealthy || WiFi.status() != WL_CONNECTED) return;

  WiFiClient client;
  WiFiClientSecure secureClient;
  HTTPClient http;
  http.setTimeout(8000);
  http.setReuse(false);
  const bool useRpc = isSupabaseRpc(activeApiBaseUrl);
  const String statusUrl = useRpc ? activeApiBaseUrl : apiStatusUrl();
  if (!beginHttp(http, client, secureClient, statusUrl)) return;

  char verHex[6];
  char txHex[6];
  snprintf(verHex, sizeof(verHex), "0x%02X", readerVersion);
  snprintf(txHex, sizeof(txHex), "0x%02X", readerTxControl);
  const bool antennaOn = readerReady && ((readerTxControl & 0x03) == 0x03);

  String body = "{\"device_ip\":\"" + WiFi.localIP().toString() +
                "\",\"reader_ready\":" + (readerReady ? "true" : "false") +
                ",\"version_reg\":\"" + verHex +
                "\",\"tx_control\":\"" + txHex +
                "\",\"antenna_on\":" + (antennaOn ? "true" : "false") +
                ",\"rssi\":" + String(WiFi.RSSI()) + "}";

  http.addHeader("Content-Type", "application/json");
  if (useRpc) {
    http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
    String rpcPayload = String("{\"p_route\":\"rfid/status\",\"p_method\":\"POST\",\"p_rfid_key\":\"") +
                        RFID_API_KEY + "\",\"p_body\":" + body + "}";
    http.POST(rpcPayload);
  } else {
    http.addHeader("X-RFID-Key", RFID_API_KEY);
    http.POST(body);
  }
  http.end();
}

void printDiagnostics() {
  const bool wifiOk = (WiFi.status() == WL_CONNECTED);
  const bool antennaOn = readerReady && ((readerTxControl & 0x03) == 0x03);

  Serial.println("\n================ RFID DIAGNOSTICS ================");

  // 1. RC522 Reader
  if (readerReady && antennaOn) {
    Serial.printf("[1] RC522 Reader : OK (chip=0x%02X, TxControl=0x%02X, RF antenna=ON)\n",
                  readerVersion, readerTxControl);
  } else if (readerReady && !antennaOn) {
    Serial.printf("[1] RC522 Reader : PROBLEM (chip=0x%02X, TxControl=0x%02X, RF antenna=OFF)\n",
                  readerVersion, readerTxControl);
  } else {
    Serial.printf("[1] RC522 Reader : PROBLEM (not detected, VersionReg=0x%02X)\n", readerVersion);
  }

  // 2. Wi-Fi
  if (wifiOk) {
    Serial.printf("[2] Wi-Fi        : OK (SSID=\"%s\", IP=%s, RSSI=%d dBm)\n",
                  WIFI_SSID, WiFi.localIP().toString().c_str(), WiFi.RSSI());
  } else {
    Serial.printf("[2] Wi-Fi        : PROBLEM (not connected to \"%s\", status=%d)\n",
                  WIFI_SSID, WiFi.status());
  }

  // 3. Backend API & MySQL
  if (apiHealthy) {
    Serial.printf("[3] Backend API  : OK (HTTP 200 -> %s)\n", activeApiBaseUrl.c_str());
  } else {
    Serial.printf("[3] Backend API  : PROBLEM (%s -> %s)\n", lastProbeUrl.c_str(), lastApiDetail.c_str());
  }

  // 4. Plain-English diagnosis of WHERE the problem is
  if (!readerReady) {
    Serial.println("[4] Problem      : RC522 WIRING/POWER -> Check 3.3V (NOT 5V), GND, SDA=D5, SCK=D18, MOSI=D23, MISO=D19, RST=D22.");
  } else if (!antennaOn) {
    Serial.println("[4] Problem      : RC522 ANTENNA OFF -> Check stable 3.3V power to RC522.");
  } else if (!wifiOk) {
    Serial.println("[4] Problem      : WI-FI -> Check hotspot name/password (must be 2.4 GHz).");
  } else if (!apiHealthy) {
    Serial.printf("[4] Problem      : SERVER/IP/FIREWALL -> Online API %s | LAN host %s / %s. Check the website host is up, or Laragon Apache & MySQL and Windows Firewall port 80.\n",
                  hasOnlineApi() ? "configured" : "not configured", SALON_PC_HOST, SALON_PC_MDNS);
  } else {
    Serial.println("[4] Problem      : NONE - System ready! Tap a 13.56 MHz RFID card.");
  }

  Serial.println("==================================================");
}

void sendCardScan(const String &uid) {
  if (!connectToWifi()) {
    Serial.println("[SCAN PROBLEM] Wi-Fi disconnected; scan not sent.");
    return;
  }

  const String body = "{\"card_uid\":\"" + uid + "\"}";
  int status = 0;
  String response;

  // Two attempts: if the server cannot be reached, re-discover the API host (online or LAN) and retry once.
  for (int attempt = 0; attempt < 2; attempt++) {
    WiFiClient client;
    WiFiClientSecure secureClient;
    HTTPClient http;
    http.setTimeout(9000);
    http.setReuse(false);
    const bool useRpc = isSupabaseRpc(activeApiBaseUrl);
    const String scanUrl = useRpc ? activeApiBaseUrl : apiScanUrl();
    if (!beginHttp(http, client, secureClient, scanUrl)) {
      Serial.println("[SCAN PROBLEM] Invalid scan URL.");
      return;
    }
    http.addHeader("Content-Type", "application/json");
    if (useRpc) {
      http.addHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
      String rpcPayload = String("{\"p_route\":\"rfid/scan\",\"p_method\":\"POST\",\"p_rfid_key\":\"") +
                          RFID_API_KEY + "\",\"p_body\":" + body + "}";
      status = http.POST(rpcPayload);
    } else {
      http.addHeader("X-RFID-Key", RFID_API_KEY);
      status = http.POST(body);
    }
    response = status > 0 ? http.getString() : http.errorToString(status);
    http.end();
    if (status > 0) break;
    Serial.printf("[SCAN RETRY] %s unreachable (%s). Re-discovering API host...\n", scanUrl.c_str(), response.c_str());
    if (!checkApiHealth()) break;
  }

  if (status == 200 && isSupabaseRpc(activeApiBaseUrl)) {
    status = extractJsonIntField(response, "\"status\":", 200);
  }

  if (status == 200) {
    if (jsonHasTrueField(response, "auto_registered")) {
      beepAutoRegistered();
      Serial.printf("[SCAN OK - NEW AUTO-REGISTERED] Card %s -> %s\n", uid.c_str(), response.c_str());
    } else {
      beepRegistered();
      Serial.printf("[SCAN OK - REGISTERED] Card %s -> %s\n", uid.c_str(), response.c_str());
    }
  } else if (status == 404 || status == 403) {
    beepUnregistered();
    Serial.printf("[SCAN REJECTED - UNREGISTERED/DEACTIVATED] Card %s -> HTTP %d %s\n", uid.c_str(), status, response.c_str());
  } else if (status == 401) {
    beepError();
    Serial.printf("[SCAN PROBLEM] HTTP 401 -> RFID_API_KEY does not match server SALON_RFID_API_KEY.\n");
  } else if (status == 503) {
    beepError();
    Serial.printf("[SCAN PROBLEM] HTTP 503 -> Server DB unavailable or SALON_RFID_API_KEY missing: %s\n", response.c_str());
  } else {
    beepError();
    Serial.printf("[SCAN PROBLEM] Card %s failed: HTTP %d (%s)\n", uid.c_str(), status, response.c_str());
  }
}

void setup() {
  Serial.begin(115200);
  ledcAttach(BUZZER_PIN, 2700, 8);
  ledcWriteTone(BUZZER_PIN, 0);
  delay(300);
  Serial.printf("\n--- Jen's Salon RFID Reader | firmware %s ---\n", FIRMWARE_VERSION);
  Serial.printf("Online API : %s\n", hasOnlineApi() ? onlineApiBaseUrl.c_str() : "(not configured)");
  Serial.printf("LAN API    : %s\n", lanApiBaseUrl.c_str());

  initRfidReader();
  connectToWifi();
  checkApiHealth();
  sendDeviceHeartbeat();
  printDiagnostics();
  lastDiagnosticAt = millis();
  beepReady();
  Serial.println("Ready. Present an RFID card.");
}

void loop() {
  const unsigned long now = millis();

  if (now - lastDiagnosticAt >= DIAGNOSTIC_INTERVAL_MS) {
    lastDiagnosticAt = now;
    if (readerReady) {
      readerVersion = reader.PCD_ReadRegister(reader.VersionReg);
      readerTxControl = reader.PCD_ReadRegister(reader.TxControlReg);
      if (readerVersion == 0x00 || readerVersion == 0xFF) {
        readerReady = false;
      } else if ((readerTxControl & 0x03) != 0x03) {
        // RC522 reset (reseat or brief 3.3V dip); re-initialize and turn RF antenna back on.
        initRfidReader();
      }
    }
    if (connectToWifi()) {
      checkApiHealth();
      sendDeviceHeartbeat();
    } else {
      apiHealthy = false;
      lastApiDetail = "Wi-Fi disconnected";
    }
    printDiagnostics();
  }

  if (!readerReady) {
    if (now - lastReaderRetryAt >= RFID_RETRY_INTERVAL_MS) {
      lastReaderRetryAt = now;
      if (initRfidReader()) {
        printDiagnostics();
      }
    }
    delay(50);
    return;
  }

  if (!reader.PICC_IsNewCardPresent()) {
    delay(30);
    return;
  }

  if (!reader.PICC_ReadCardSerial()) {
    beepError();
    Serial.println("[SCAN PROBLEM] Card detected in RF field, but UID read failed. Hold card flat and still.");
    delay(150);
    return;
  }

  const String uid = cardUidToHex(reader.uid);
  if (uid != lastCardUid || now - lastScanAt > 3000) {
    Serial.printf("[CARD TAPPED] UID = %s -> sending to %s\n", uid.c_str(), apiScanUrl().c_str());
    sendCardScan(uid);
    lastCardUid = uid;
    lastScanAt = now;
  }

  reader.PICC_HaltA();
  reader.PCD_StopCrypto1();
  delay(100);
}
