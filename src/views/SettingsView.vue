<script lang="ts">
import { ref, onMounted } from 'vue';
import api from '../helpers/api';
import { useRoute } from 'vue-router'
import { useAuthStore } from '../stores/auth';
import { useDateFormat, useNow } from '@vueuse/core'
import { format, formatDistance, formatRelative, subDays, subMonths, subYears, addDays, addMonths, addYears } from 'date-fns'

import MainNavigation from '@/components/MainNavigation.vue';
import { fitCalibration, nominalVoltage, parseMeasurement, type Calibration } from '../helpers/analogout010v';
import { CAL420MA_POINTS, MAX_OFFSET_MA, nominalCurrent } from '../helpers/analogout420ma';

// The two set points of the 0-10V calibration, in V. Far apart for a
// precise gain, but clear of both rails (the amplifier can't reach exactly
// 0 V with a positive offset, and runs from 12 V).
const CAL010V_POINTS = [1, 9];

function emptyCal010vRows() {
  return [0, 1, 2, 3].map(() => ({ nominal: [null, null] as (number | null)[], measured: ['', ''], busy: false }));
}

// The device never sends stored passwords and tokens; it returns this mask
// instead and keeps the stored value when the mask is sent back (see
// SecretMask in smartpi/config).
const SECRET_MASK = '********';


// Device configuration page: a tabbed form (measurements, MQTT, SmartPi
// Cloud, FTP, Modbus, energy-meter protocol, database/InfluxDB, base
// settings, expert settings, network) over two config objects fetched from
// the device - `smartpiConfiguration` (general/service config) and
// `smartpiACConfiguration` (AC measurement config). There is no explicit
// "Save" button for most fields: every input auto-saves on change/input
// (see saveChange/saveACChange below), so edits take effect immediately.
export default {
  name: 'SettingsView',
  components: { MainNavigation},

  data: () => ({
    loaded: false,
    smartpiConfiguration: {} as any,
    smartpiACConfiguration: {} as any,
    selected: '',
    networkConnections: {} as any,
    // "Add IP" inline form's visibility, keyed by connection name (one
    // network connection can have its add-form open at a time - or, since
    // this is keyed per connection, technically several at once).
    addIpLine: [] as any,
    newIpAddress: '',
    newCIDRSuffix: 24,
    // API tokens tab: the token list plus the inline "create token" form's
    // state, same open/close-toggle idiom as addIpLine above for the
    // network tab.
    deviceTokens: [] as any[],
    showCreateToken: false,
    newTokenLabel: '',
    newTokenScopes: [] as string[],
    availableScopes: ['values:read', 'digitalout', 'analogout', 'analogin', 'config:read', 'config:write', 'network', 'i2c:scan'],
    // I2C tab: result of the last scan (or {} before the first one), plus a
    // busy flag for the scan button - unlike the other lazily-loaded tabs
    // this one is meant to be re-run on demand (via its own button), since
    // the bus can change - a module plugged in - while the page stays open.
    i2cScan: {} as any,
    i2cScanning: false,
    i2cScanError: false,
    // Modules tab: 0-10V output module calibration assistant. current is
    // what the SmartPi has stored (identity when uncalibrated); rows hold
    // the measurement in progress per output: nominal voltage of the DAC
    // code actually set for each point, and what the user measured there.
    cal010v: {
      address: '0x60',
      // calibration section of the module box expanded (accordion)
      open: false,
      points: CAL010V_POINTS,
      current: null as Calibration[] | null,
      calibrated: false,
      rows: emptyCal010vRows(),
      error: '',
      info: '',
    },
    // Modules tab: 4-20mA output module (one output) calibration, same idea
    // as cal010v with the two points 4 and 20 mA.
    cal420: {
      address: '0x60',
      open: false,
      points: CAL420MA_POINTS,
      current: null as Calibration | null,
      calibrated: false,
      nominal: [null, null] as (number | null)[],
      measured: ['', ''],
      busy: false,
      error: '',
      info: '',
    },
    // Update tab: firmware/package version info, .deb upload state, and job
    // status - the job is shared between the upload and the apt-install
    // actions below since only one update job can run on the device at a
    // time.
    updateRunningVersion: '',
    updateInstalledVersion: undefined as string | undefined,
    updateFile: null as File | null,
    updateUploading: false,
    updateError: '',
    updateJob: null as any,
    updateJobTimer: null as any,
    // apt (Debian package) section of the Update tab
    aptRefreshing: false,
    aptRefreshOutput: '',
    aptRefreshError: '',
    aptSearchQuery: '',
    aptSearchResults: [] as any[],
    aptSearching: false,
    aptSearchError: '',
    aptUpgradable: [] as any[],
    aptUpgradableLoading: false,
    aptUpgradableError: '',
    // Password visibility toggles for the various password fields below
    // (each field has its own show/hide eye-icon button in the template).
    showMQTTpass: false,
    showSmartpicloudMQTTpass: false,
    showFTPpass: false,
    showInfluxpassword: false,
    // name of the secret field whose mask was removed for typing (see
    // secretFocus/secretBlur)
    maskedSecret: '',
    // Users tab: the local Linux account list, plus the inline "create
    // user" form's state (same open/close-toggle idiom as the network and
    // API tokens tabs), and per-username state for the inline "change
    // password" form each row carries.
    users: [] as any[],
    showCreateUser: false,
    newUsername: '',
    newUserPassword: '',
    newUserPasswordConfirm: '',
    showNewUserPassword: false,
    createUserError: '',
    changePasswordOpen: {} as Record<string, boolean>,
    changePasswordValue: {} as Record<string, string>,
    changePasswordConfirm: {} as Record<string, string>,
    changePasswordVisible: {} as Record<string, boolean>,
    changePasswordError: {} as Record<string, string>,
    changePasswordSuccess: {} as Record<string, string>
  }),
  methods: {

    // Loads both config objects once on mount (see created() below).
    fetchConfigdata: async function() {

      Promise.all([
        api.get('/config/readsmartpiconfiguration'),
        api.get('/config/readsmartpiacconfiguration')
      ])
        .then(response => {

          this.smartpiConfiguration = response[0].data;
          this.smartpiACConfiguration = response[1].data;
          console.log("Config: ");
          console.log(this.smartpiConfiguration);
          console.log("AC: ");
          console.log(this.smartpiACConfiguration);

          this.loaded = true;
        })
        .catch(error => {
          console.log(error);
        });

    },
    // Sends the *entire* smartpiACConfiguration object back to the device on
    // every change (whole-object PUT-via-POST, not a per-field patch) -
    // called from `@change`/`@input` on individual fields throughout the AC
    // config tabs (measurements, energy meter) below, as well as from the
    // changeFrequency/changeCt helpers.
    saveACChange: function () {
      console.log("Save ACConfig");
      console.log(this.smartpiACConfiguration);
      api.post('/config/writesmartpiacconfiguration',{"type": "config", "msg": this.smartpiACConfiguration })
      .then(function (response) {
        console.log(response);
      })
      .catch(function (error) {
        console.log(error);
      });

    },
    // Same as saveACChange() above, but for smartpiConfiguration (the
    // general/service config: MQTT, cloud, FTP, database, base settings).
    // A secret field shows the mask; it is emptied for typing and the mask
    // is put back if nothing was typed, so the stored value stays. Typing
    // (even deleting everything) replaces the stored value.
    secretFocus: function (field: string) {
      if (this.smartpiConfiguration[field] === SECRET_MASK) {
        this.smartpiConfiguration[field] = '';
        this.maskedSecret = field;
      }
    },
    secretBlur: function (field: string) {
      if (this.maskedSecret === field && this.smartpiConfiguration[field] === '') {
        this.smartpiConfiguration[field] = SECRET_MASK;
      }
      this.maskedSecret = '';
    },
    secretInput: function () {
      this.maskedSecret = '';
      this.saveChange();
    },
    saveChange: function () {
      api.post('/config/writesmartpiconfiguration',{"type": "config", "msg": this.smartpiConfiguration })
      .then(function (response) {
        console.log(response);
      })
      .catch(function (error) {
        console.log(error);
      });

    },
    // The change* helpers below back the various dropdown pickers in the
    // template (frequency, CT type, log level, MQTT scheme): update the
    // relevant field on the in-memory config object, then immediately
    // persist via saveChange()/saveACChange(), same auto-save pattern as
    // the plain `@input`-bound text fields.
    changeFrequency: function (frequency: number) {
      this.smartpiACConfiguration.PowerFrequency = frequency;
      this.saveACChange();
    },
    // `phase` is 1/2/3 for L1/L2/L3, 4 for the neutral conductor - see the
    // "Neutral" row in the measurements tab.
    changeCt: function (cttype: string, phase) {
      this.smartpiACConfiguration.CTType[phase] = cttype;
      this.saveACChange();
    },
    // CT type "X/mA": current-output CT with any ratio, primary current in
    // A (CTTypePrimaryCurrent) and rated secondary current in mA
    // (CTTypeSecondaryCurrent), at most 100 mA - same limit as the
    // backend (ValidCustomCT).
    customCtValues: function (phase: number): [number, number] {
      const conf = this.smartpiACConfiguration;
      const a = Number(String(conf.CTTypePrimaryCurrent?.[phase] ?? '').trim().replace(',', '.'));
      const ma = Number(String(conf.CTTypeSecondaryCurrent?.[phase] ?? '').trim().replace(',', '.'));
      return [a, ma];
    },
    customCtValid: function (phase: number): boolean {
      const [a, ma] = this.customCtValues(phase);
      return a > 0 && ma > 0 && ma <= 100;
    },
    // The burden is fixed (7.5 Ohm, as for the SCT013 - there is no other
    // on the board) and the ADE7878 input takes at most 0.5 V peak =
    // 0.5/sqrt(2) = 353.55 mV rms, so a CT may only drive up to
    // 353.55 mV / 7.5 Ohm = 47.14 mA. Returns the primary current up to
    // which the configured CT can be used and that as percent of its
    // rating, or null if that is at least CT_WARN_PCT % of the rating (or
    // the input isn't valid yet). Calculated from the exact values; only
    // the displayed numbers are rounded.
    customCtLimit: function (phase: number): { maxA: number; pct: number } | null {
      if (!this.customCtValid(phase)) {
        return null;
      }
      const [a, ma] = this.customCtValues(phase);
      const maxMa = 500 / Math.SQRT2 / 7.5; // 47.1405 mA
      const pct = (100 * maxMa) / ma;
      // Below 90 % of the rating only: a 50 mA CT like the SCT013 reaches
      // 94.3 % and is used like that throughout, no need to warn there.
      if (pct >= 90) {
        return null;
      }
      return { maxA: (a * maxMa) / ma, pct };
    },
    customCtWarning: function (phase: number): string {
      const l = this.customCtLimit(phase);
      if (!l) {
        return '';
      }
      const [a, ma] = this.customCtValues(phase);
      const loc = this.$i18n.locale;
      const n = (v: number, d = 0) => v.toLocaleString(loc, { useGrouping: false, maximumFractionDigits: d });
      // Rounded down, so the displayed limit is never above the real one.
      const down = (v: number, d: number) => Math.floor(v * 10 ** d) / 10 ** d;
      return this.$t('secondarycurrent_warning', { ma: n(ma, 2), max: n(down(l.maxA, 1), 1), pct: n(down(l.pct, 1), 1), a: n(a) }) as string;
    },
    customCtLabel: function (phase: number): string {
      const [a, ma] = this.customCtValues(phase);
      if (!this.customCtValid(phase)) {
        return this.$t('X/mA') as string;
      }
      // No thousands separator: "6.666A" would read as 6.666 A on the German page.
      const n = (v: number) => v.toLocaleString(this.$i18n.locale, { useGrouping: false, maximumFractionDigits: 2 });
      return `${n(a)}A/${n(ma)}mA`;
    },
    changeLoglevel: function (loglevel: string) {
      this.smartpiConfiguration.LogLevel = loglevel;
      this.saveChange();
    },
    changeMQTTbrokerscheme: function (scheme: string) {
      console.log(scheme);
      this.smartpiConfiguration.MQTTbrokerscheme = scheme;
      this.saveChange();
    },
    changeSmartpicloudMQTTbrokerscheme: function (scheme: string) {
      console.log(scheme);
      this.smartpiConfiguration.SmartpicloudMQTTbrokerscheme = scheme;
      this.saveChange();
    },
    // Fetches the device's network connections/addresses; only called when
    // the "Network settings" tab is opened (see its @click in the template)
    // rather than eagerly on mount, since it's a separate, beta-labeled
    // feature from the rest of this page.
    loadNetworkConfig: function() {
      console.log("Load Network Config");
      api.get('/config/network/listconnections')
      .then( (response) => {
        console.log(response);
        this.networkConnections = response.data;
        console.log(this.networkConnections);
      })
      .catch(function (error) {
        console.log(error);
      });
    },
    // Unused/unimplemented stub - the template's delete/trash action calls
    // removeIp() below instead.
    deleteAddress: function(connectionName, Ipv4Address) {
      console.log("DELETE: "+connectionName+ "   " + Ipv4Address);
    },
    // Adds newIpAddress/newCIDRSuffix as a static address on the given
    // connection, then replaces networkConnections with the response
    // (the API returns the full updated connection list) and closes that
    // connection's inline "add IP" form.
    addIp: function (connectionName) {
      console.log(connectionName);
      console.log(this.newIpAddress);
      
      api.post(`/config/network/addstaticiptoconnection/ip/${this.newIpAddress}/cidrsuffix/${this.newCIDRSuffix}/connection/${connectionName}`)
      .then( (response) => {
        console.log(response);
        this.networkConnections = response.data;
        this.addIpLine[connectionName] = false;
        console.log(this.networkConnections);
      })
      .catch(function (error) {
        console.log(error);
      });
      
    },
    // Removes a static address from the given connection (only offered in
    // the template for manually-assigned addresses when more than one
    // remains, so a connection can't be left with no address at all).
    removeIp: function (connectionName, ipaddress, cidrsuffix) {
      console.log(connectionName);
      console.log(ipaddress);
      console.log(cidrsuffix);
      
      api.post(`/config/network/removestaticipfromconnection/ip/${ipaddress}/cidrsuffix/${cidrsuffix}/connection/${connectionName}`)
      .then( (response) => {
        console.log(response);
        this.networkConnections = response.data;
        console.log(this.networkConnections);
      })
      .catch(function (error) {
        console.log(error);
      });

    },

    // Loads the device token list. Called when the API tokens tab is opened
    // rather than eagerly on mount, same lazy pattern as
    // loadNetworkConfig() above for the network tab.
    fetchDeviceTokens: function () {
      api.get('/tokens')
      .then((response) => {
        this.deviceTokens = response.data;
      })
      .catch(function (error) {
        console.log(error);
      });
    },
    // Creates a token with the entered label and the checked scopes, then
    // reloads the list so the new token - secret included - shows up
    // immediately. There is no separate "here is your token, copy it now"
    // dialog: the secret stays visible in the list for as long as the
    // token exists, so a lost copy is a non-event.
    createDeviceToken: function () {
      if (!this.newTokenLabel || this.newTokenScopes.length === 0) {
        return;
      }
      api.post('/tokens', { label: this.newTokenLabel, scopes: this.newTokenScopes })
      .then(() => {
        this.newTokenLabel = '';
        this.newTokenScopes = [];
        this.showCreateToken = false;
        this.fetchDeviceTokens();
      })
      .catch(function (error) {
        console.log(error);
      });
    },
    // Revokes a token. This takes effect on the very next request made
    // with it - the server checks the token store on every request rather
    // than trusting a signature, which is what makes revocation here
    // actually work.
    deleteDeviceToken: function (id: string) {
      if (!window.confirm(this.$t('apitokens_confirmdelete') as string)) {
        return;
      }
      api.delete(`/tokens/${id}`)
      .then(() => {
        this.fetchDeviceTokens();
      })
      .catch(function (error) {
        console.log(error);
      });
    },
    // Renders lastUsedAt as "3 minutes ago" / "2 days ago"; a token that
    // was created but never used yet shows a placeholder instead of a
    // formatted null.
    formatLastUsed: function (lastUsedAt: string | null) {
      if (!lastUsedAt) {
        return this.$t('apitokens_never');
      }
      return formatDistance(new Date(lastUsedAt), new Date(), { addSuffix: true });
    },
    // Maps a scope value ("config:read") to its translated label - the
    // colon can't be part of an i18n key, so it is stripped for the lookup.
    scopeLabel: function (scope: string) {
      return this.$t('scope_' + scope.replace(':', ''));
    },

    // Users tab -----------------------------------------------------------

    // Loads the local account list. Called when the tab is opened rather
    // than eagerly on mount, same lazy pattern as the network/tokens tabs.
    fetchUsers: function () {
      api.get('/users')
      .then((response) => {
        if ((response as any).isAxiosError) {
          return;
        }
        this.users = response.data || [];
      })
      .catch((error) => {
        console.log(error);
      });
    },
    // Creates a new local Linux account with the entered username/password,
    // then reloads the list so it shows up immediately.
    createUser: function () {
      this.createUserError = '';
      if (!this.newUsername || !this.newUserPassword) {
        return;
      }
      if (this.newUserPassword !== this.newUserPasswordConfirm) {
        this.createUserError = this.$t('users_passwordmismatch') as string;
        return;
      }
      api.post('/users', { username: this.newUsername, password: this.newUserPassword })
      .then((response) => {
        if ((response as any).isAxiosError) {
          this.createUserError = (response as any).response?.data?.message || (this.$t('users_createerror') as string);
          return;
        }
        this.newUsername = '';
        this.newUserPassword = '';
        this.newUserPasswordConfirm = '';
        this.showCreateUser = false;
        this.fetchUsers();
      })
      .catch((error) => {
        console.log(error);
        this.createUserError = this.$t('users_createerror') as string;
      });
    },
    // Opens/closes a given user row's inline "change password" form,
    // clearing any previous error/success message from a prior attempt.
    toggleChangePassword: function (username: string) {
      this.changePasswordOpen[username] = !this.changePasswordOpen[username];
      this.changePasswordError[username] = '';
      this.changePasswordSuccess[username] = '';
    },
    // Sets a new password for the given local account - used both for the
    // logged-in user's own account and for any other listed account, there
    // is no separate "admin" capability in this app (see ChangeUserPassword
    // in the Go backend for why that's an intentional, not missing, check).
    changeUserPassword: function (username: string) {
      this.changePasswordError[username] = '';
      this.changePasswordSuccess[username] = '';
      const newPassword = this.changePasswordValue[username];
      if (!newPassword) {
        return;
      }
      if (newPassword !== this.changePasswordConfirm[username]) {
        this.changePasswordError[username] = this.$t('users_passwordmismatch') as string;
        return;
      }
      api.post(`/users/${username}/password`, { password: newPassword })
      .then((response) => {
        if ((response as any).isAxiosError) {
          this.changePasswordError[username] = (response as any).response?.data?.message || (this.$t('error_change_password') as string);
          return;
        }
        this.changePasswordValue[username] = '';
        this.changePasswordConfirm[username] = '';
        this.changePasswordSuccess[username] = this.$t('success_change_password') as string;
      })
      .catch((error) => {
        console.log(error);
        this.changePasswordError[username] = this.$t('error_change_password') as string;
      });
    },

    // FTP tab: upload schedule ---------------------------------------------

    // Marks every hour as an upload time - the "hourly" quick choice next
    // to the per-hour checkboxes.
    setFtpHourly: function () {
      if (!this.smartpiConfiguration.FTPsendtimes) {
        return;
      }
      for (let h = 0; h < 24; h++) {
        this.smartpiConfiguration.FTPsendtimes[h] = true;
      }
      this.saveChange();
    },
    // Clears every hour - the counterpart to setFtpHourly() above.
    clearFtpHours: function () {
      if (!this.smartpiConfiguration.FTPsendtimes) {
        return;
      }
      for (let h = 0; h < 24; h++) {
        this.smartpiConfiguration.FTPsendtimes[h] = false;
      }
      this.saveChange();
    },

    // Scans the configured I2C bus for occupied addresses. Called when the
    // I2C tab is opened, and again from its own "Scan" button.
    scanI2c: function () {
      this.i2cScanning = true;
      this.i2cScanError = false;
      api.get('/i2c/scan')
      .then((response) => {
        this.i2cScanning = false;
        // The shared api client resolves instead of rejecting on an HTTP
        // error (see helpers/api.ts): on failure, `response` here is the
        // Axios error object itself, not a real response, so isAxiosError
        // is the only reliable way to tell the two apart.
        if ((response as any).isAxiosError) {
          this.i2cScanError = true;
          return;
        }
        this.i2cScan = response.data;
      })
      .catch((error) => {
        // Only reached for a network-level failure - see the note above.
        console.log(error);
        this.i2cScanning = false;
        this.i2cScanError = true;
      });
    },
    // Maps an i2c scan entry's status to a Bootstrap badge class - "in_use"
    // (an address already claimed by a kernel driver) is shown as a warning
    // rather than the plain success green a freshly detected device gets.
    i2cStatusBadgeClass: function (status: string) {
      return status === 'in_use' ? 'text-bg-warning' : 'text-bg-success';
    },
    // Builds the hint cell's text: which SmartPi module a scanned address
    // most likely belongs to. 0x38 and 0x51 are shown as fact, not hedged
    // with "possibly" like the other, genuinely ambiguous address ranges:
    // they're both fixed addresses on the SmartPi board itself (the
    // ADE7878 metering chip and the RTC), always present at exactly that
    // address, not a guess narrowed down from a range shared with other
    // chips - unlike the plug-in modules below, and unlike device.hint
    // (which the backend leaves empty for 0x51 in the first place, since it
    // has no address-range guess to offer for it).
    i2cHintText: function (device: any) {
      const fixedAddresses: Record<string, string> = {
        '0x38': this.$t('i2c_module_ade7878') as string,
        '0x51': this.$t('i2c_module_rtc') as string,
      };
      if (fixedAddresses[device.address]) {
        return fixedAddresses[device.address];
      }
      if (!device.hint) {
        return '';
      }
      const modules: Record<string, string> = {
        MCP23017: this.$t('i2c_module_mcp23017') as string,
        MCP3424: this.$t('i2c_module_mcp3424') as string,
        MCP4725: this.$t('i2c_module_mcp4725') as string,
        MCP4728: this.$t('i2c_module_mcp4728') as string,
        'MCP4725/MCP4728': `${this.$t('i2c_module_mcp4725')} / ${this.$t('i2c_module_mcp4728')}`,
      };
      const prefix = this.$t('i2c_hintprefix') as string;
      const module = modules[device.hint];
      return module ? `${prefix}: ${device.hint} (${module})?` : `${prefix}: ${device.hint}?`;
    },

    // 0-10V calibration (Modules tab) -----------------------------------

    // Turns an api call result into an error text, or '' on success - the
    // shared api client resolves with the Axios error instead of rejecting
    // (see scanI2c above).
    cal010vError: function (response: any): string {
      if (!response || !response.isAxiosError) {
        return '';
      }
      const msg = response.response?.data?.message;
      return (this.$t('cal010v_error') as string) + (msg ? ': ' + msg : '');
    },
    loadCal010v: function () {
      this.cal010v.error = '';
      this.cal010v.info = '';
      this.cal010v.rows = emptyCal010vRows();
      api.get(`/module/analogout010v/${this.cal010v.address}/calibration`)
      .then((response: any) => {
        const err = this.cal010vError(response);
        if (err) {
          this.cal010v.error = err;
          this.cal010v.current = null;
          return;
        }
        this.cal010v.current = response.data.outputs;
        this.cal010v.calibrated = response.data.calibrated;
      });
    },
    // Drives output i (0-3) to set point p (index into points) and records
    // the nominal voltage of the code the backend chose for it.
    setCal010vPoint: function (i: number, p: number) {
      const row = this.cal010v.rows[i];
      row.busy = true;
      this.cal010v.error = '';
      this.cal010v.info = '';
      api.put(`/module/analogout010v/${this.cal010v.address}/${i + 1}/${this.cal010v.points[p]}`)
      .then((response: any) => {
        row.busy = false;
        const err = this.cal010vError(response);
        if (err) {
          this.cal010v.error = err;
          return;
        }
        row.nominal[p] = nominalVoltage(response.data.channels[i]);
      });
    },
    // The new calibration of output i from its two measurements, null while
    // incomplete, undefined if the numbers don't give a plausible one.
    cal010vFit: function (i: number): Calibration | null | undefined {
      const row = this.cal010v.rows[i];
      const m = row.measured.map((v: string) => parseMeasurement(v));
      if (row.nominal[0] === null || row.nominal[1] === null || m.some(isNaN)) {
        return null;
      }
      return fitCalibration(row.nominal[0], m[0], row.nominal[1], m[1]) ?? undefined;
    },
    formatCal010v: function (c: Calibration | null | undefined): string {
      if (!c) {
        return '';
      }
      // Decimal comma on the German page, same as the measurement inputs.
      const locale = this.$i18n.locale;
      const num = (v: number, digits: number) => v.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
      const mv = c.offset * 1000;
      return `× ${num(c.gain, 6)}  ${mv >= 0 ? '+' : ''}${num(mv, 1)} mV`;
    },
    // Stores the new fits; outputs without a complete new measurement keep
    // their current calibration.
    saveCal010v: function () {
      if (!this.cal010v.current) {
        return;
      }
      const fits = [0, 1, 2, 3].map((i) => this.cal010vFit(i));
      if (fits.some((f) => f === undefined)) {
        this.cal010v.error = this.$t('cal010v_invalid') as string;
        return;
      }
      if (fits.every((f) => f === null)) {
        this.cal010v.error = this.$t('cal010v_nothing') as string;
        return;
      }
      const outputs = fits.map((f, i) => f ?? this.cal010v.current![i]);
      api.put(`/module/analogout010v/${this.cal010v.address}/calibration`, { outputs })
      .then((response: any) => {
        const err = this.cal010vError(response);
        if (err) {
          this.cal010v.error = err;
          return;
        }
        this.loadCal010v();
        this.cal010v.info = this.$t('cal010v_saved') as string;
      });
    },
    deleteCal010v: function () {
      if (!window.confirm(this.$t('cal010v_confirmdelete') as string)) {
        return;
      }
      api.delete(`/module/analogout010v/${this.cal010v.address}/calibration`)
      .then((response: any) => {
        const err = this.cal010vError(response);
        if (err) {
          this.cal010v.error = err;
          return;
        }
        this.loadCal010v();
        this.cal010v.info = this.$t('cal010v_deleted') as string;
      });
    },
    zeroCal010v: function () {
      api.put(`/module/analogout010v/${this.cal010v.address}`, { voltages: [0, 0, 0, 0] })
      .then((response: any) => {
        const err = this.cal010vError(response);
        this.cal010v.error = err;
        this.cal010v.info = err ? '' : (this.$t('cal010v_zeroed') as string);
      });
    },

    // 4-20mA calibration (Modules tab) ----------------------------------

    loadCal420: function () {
      this.cal420.error = '';
      this.cal420.info = '';
      this.cal420.nominal = [null, null];
      this.cal420.measured = ['', ''];
      api.get(`/module/analogout420ma/${this.cal420.address}/calibration`)
      .then((response: any) => {
        const err = this.cal010vError(response);
        if (err) {
          this.cal420.error = err;
          this.cal420.current = null;
          return;
        }
        this.cal420.current = { gain: response.data.gain, offset: response.data.offset };
        this.cal420.calibrated = response.data.calibrated;
      });
    },
    // Drives the output to set point p and records the nominal current of
    // the code the backend chose for it.
    setCal420Point: function (p: number) {
      this.cal420.busy = true;
      this.cal420.error = '';
      this.cal420.info = '';
      api.put(`/module/analogout420ma/${this.cal420.address}/${this.cal420.points[p]}`)
      .then((response: any) => {
        this.cal420.busy = false;
        const err = this.cal010vError(response);
        if (err) {
          this.cal420.error = err;
          return;
        }
        this.cal420.nominal[p] = nominalCurrent(response.data.dacvalue);
      });
    },
    // null while incomplete, undefined if implausible - as cal010vFit.
    cal420Fit: function (): Calibration | null | undefined {
      const n = this.cal420.nominal;
      const m = this.cal420.measured.map((v: string) => parseMeasurement(v));
      if (n[0] === null || n[1] === null || m.some(isNaN)) {
        return null;
      }
      return fitCalibration(n[0], m[0], n[1], m[1], MAX_OFFSET_MA) ?? undefined;
    },
    formatCal420: function (c: Calibration | null | undefined): string {
      if (!c) {
        return '';
      }
      const locale = this.$i18n.locale;
      const num = (v: number, digits: number) => v.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
      const ua = c.offset * 1000;
      return `× ${num(c.gain, 6)}  ${ua >= 0 ? '+' : ''}${num(ua, 0)} µA`;
    },
    saveCal420: function () {
      const fit = this.cal420Fit();
      if (fit === undefined) {
        this.cal420.error = this.$t('cal420_invalid') as string;
        return;
      }
      if (fit === null) {
        this.cal420.error = this.$t('cal420_nothing') as string;
        return;
      }
      api.put(`/module/analogout420ma/${this.cal420.address}/calibration`, fit)
      .then((response: any) => {
        const err = this.cal010vError(response);
        if (err) {
          this.cal420.error = err;
          return;
        }
        this.loadCal420();
        this.cal420.info = this.$t('cal010v_saved') as string;
      });
    },
    deleteCal420: function () {
      if (!window.confirm(this.$t('cal420_confirmdelete') as string)) {
        return;
      }
      api.delete(`/module/analogout420ma/${this.cal420.address}/calibration`)
      .then((response: any) => {
        const err = this.cal010vError(response);
        if (err) {
          this.cal420.error = err;
          return;
        }
        this.loadCal420();
        this.cal420.info = this.$t('cal420_deleted') as string;
      });
    },
    minCal420: function () {
      api.put(`/module/analogout420ma/${this.cal420.address}/4`)
      .then((response: any) => {
        const err = this.cal010vError(response);
        this.cal420.error = err;
        this.cal420.info = err ? '' : (this.$t('cal420_minned') as string);
      });
    },

    // Update tab -------------------------------------------------------

    // Loads the running (currently executing) and dpkg-installed versions.
    // installedVersion is omitted by the API if the smartpi package was
    // never installed via dpkg.
    fetchUpdateVersion: function () {
      api.get('/update/version')
      .then((response) => {
        if ((response as any).isAxiosError) {
          return;
        }
        this.updateRunningVersion = response.data.runningVersion;
        this.updateInstalledVersion = response.data.installedVersion;
      })
      .catch((error) => {
        console.log(error);
      });
    },
    // Called once when the tab is opened: loads version info, the current
    // upgradable-package list, and checks whether a job is already running
    // (e.g. started before this page was opened) so it can be picked up.
    openUpdateTab: function () {
      this.fetchUpdateVersion();
      this.fetchUpdateUpgradable();
      api.get('/update/status')
      .then((response) => {
        if ((response as any).isAxiosError) {
          return;
        }
        this.updateJob = response.data;
        if (this.updateJob.state === 'running') {
          this.startUpdateJobPolling();
        }
      })
      .catch((error) => {
        console.log(error);
      });
    },
    // File input change handler - v-model doesn't work on <input type="file">.
    onUpdateFileSelected: function (event: Event) {
      const files = (event.target as HTMLInputElement).files;
      this.updateFile = files && files.length > 0 ? files[0] : null;
    },
    // Uploads the selected .deb and, on success, starts polling the job it
    // kicks off. A 409 means a job is already running (started elsewhere) -
    // its message is shown, but polling is started anyway so that job's
    // progress still shows up here.
    uploadUpdatePackage: function () {
      if (!this.updateFile) {
        return;
      }
      this.updateUploading = true;
      this.updateError = '';
      const formData = new FormData();
      formData.append('file', this.updateFile);
      api.post('/update/package', formData)
      .then((response) => {
        this.updateUploading = false;
        if ((response as any).isAxiosError) {
          this.updateError = (response as any).response?.data?.message || (this.$t('update_upload_error') as string);
          if ((response as any).response?.status === 409) {
            this.startUpdateJobPolling();
          }
          return;
        }
        this.updateFile = null;
        this.updateJob = response.data;
        this.startUpdateJobPolling();
      })
      .catch((error) => {
        console.log(error);
        this.updateUploading = false;
        this.updateError = this.$t('update_upload_error') as string;
      });
    },
    // Polls /update/status every few seconds until the job is no longer
    // running. A single failed request here is expected (e.g. the web
    // server restarting mid-install of its own package) and not treated as
    // an error - it's just picked up again on the next tick.
    startUpdateJobPolling: function () {
      if (this.updateJobTimer) {
        return;
      }
      this.updateJobTimer = setInterval(() => {
        api.get('/update/status')
        .then((response) => {
          if ((response as any).isAxiosError) {
            return;
          }
          this.updateJob = response.data;
          if (this.updateJob.state === 'succeeded' || this.updateJob.state === 'failed') {
            this.stopUpdateJobPolling();
          }
        })
        .catch((error) => {
          console.log(error);
        });
      }, 2500);
    },
    stopUpdateJobPolling: function () {
      if (this.updateJobTimer) {
        clearInterval(this.updateJobTimer);
        this.updateJobTimer = null;
      }
    },
    // Maps a job state to a Bootstrap badge class.
    updateJobBadgeClass: function (state: string) {
      const classes: Record<string, string> = {
        running: 'text-bg-primary',
        succeeded: 'text-bg-success',
        failed: 'text-bg-danger',
      };
      return classes[state] || 'text-bg-secondary';
    },
    // True while any update/install job is running - used to disable the
    // upload and apt-install buttons, since only one job runs at a time.
    isUpdateJobRunning: function () {
      return !!this.updateJob && this.updateJob.state === 'running';
    },

    // apt (Debian package) section --------------------------------------

    aptRefresh: function () {
      this.aptRefreshing = true;
      this.aptRefreshError = '';
      api.post('/apt/refresh')
      .then((response) => {
        this.aptRefreshing = false;
        if ((response as any).isAxiosError) {
          this.aptRefreshError = (response as any).response?.data?.message || (this.$t('update_apt_refresh_error') as string);
          return;
        }
        this.aptRefreshOutput = response.data.output;
        this.fetchUpdateUpgradable();
      })
      .catch((error) => {
        console.log(error);
        this.aptRefreshing = false;
        this.aptRefreshError = this.$t('update_apt_refresh_error') as string;
      });
    },
    aptSearch: function () {
      if (!this.aptSearchQuery.trim()) {
        return;
      }
      this.aptSearching = true;
      this.aptSearchError = '';
      api.get('/apt/search', { params: { q: this.aptSearchQuery } })
      .then((response) => {
        this.aptSearching = false;
        if ((response as any).isAxiosError) {
          this.aptSearchError = (response as any).response?.data?.message || (this.$t('update_apt_search_error') as string);
          return;
        }
        // A Go backend serializes a nil/empty slice as `null`, not `[]`.
        this.aptSearchResults = response.data || [];
      })
      .catch((error) => {
        console.log(error);
        this.aptSearching = false;
        this.aptSearchError = this.$t('update_apt_search_error') as string;
      });
    },
    fetchUpdateUpgradable: function () {
      this.aptUpgradableLoading = true;
      this.aptUpgradableError = '';
      api.get('/apt/upgradable')
      .then((response) => {
        this.aptUpgradableLoading = false;
        if ((response as any).isAxiosError) {
          this.aptUpgradableError = (response as any).response?.data?.message || (this.$t('update_apt_upgradable_error') as string);
          return;
        }
        // A Go backend serializes a nil/empty slice as `null`, not `[]`.
        this.aptUpgradable = response.data || [];
      })
      .catch((error) => {
        console.log(error);
        this.aptUpgradableLoading = false;
        this.aptUpgradableError = this.$t('update_apt_upgradable_error') as string;
      });
    },
    // Installs (or upgrades, when the package is already installed) a
    // package by name, then polls the same job-status endpoint as the .deb
    // upload above.
    aptInstall: function (pkg: string, version: string = '') {
      this.updateError = '';
      api.post('/apt/install', { package: pkg, version: version })
      .then((response) => {
        if ((response as any).isAxiosError) {
          this.updateError = (response as any).response?.data?.message || (this.$t('update_apt_install_error') as string);
          if ((response as any).response?.status === 409) {
            this.startUpdateJobPolling();
          }
          return;
        }
        this.updateJob = response.data;
        this.startUpdateJobPolling();
      })
      .catch((error) => {
        console.log(error);
        this.updateError = this.$t('update_apt_install_error') as string;
      });
    },
    // Upgrades every package listed in aptUpgradable in one apt-get run,
    // then polls the same job-status endpoint as aptInstall above.
    aptUpgradeAll: function () {
      this.updateError = '';
      api.post('/apt/upgrade-all')
      .then((response) => {
        if ((response as any).isAxiosError) {
          this.updateError = (response as any).response?.data?.message || (this.$t('update_apt_upgrade_all_error') as string);
          if ((response as any).response?.status === 409) {
            this.startUpdateJobPolling();
          }
          return;
        }
        this.updateJob = response.data;
        this.startUpdateJobPolling();
      })
      .catch((error) => {
        console.log(error);
        this.updateError = this.$t('update_apt_upgrade_all_error') as string;
      });
    }

  },
  created() {

    // Skip when setup() already bounced us to /login for lacking a token -
    // otherwise this fires an unauthenticated request that 401s and races
    // the redirect above with a second one that doesn't remember the path.
    if (this.loggedIn) {
      this.fetchConfigdata();
    }

  },
  beforeUnmount() {
    this.stopUpdateJobPolling();
  },
  setup() {
    const authStore = useAuthStore();
    const route = useRoute();
    // Unlike the other views (dashboard, line/energy chart, export), this
    // is the one place in the app that actively enforces login - see the
    // note in helpers/router.ts for why that's not handled centrally.
    if (!authStore.token) {
        authStore.redirectToLoginWithPath(route.path);
        return { loggedIn: false };
    }

    return {
     route,
      useDateFormat,
      loggedIn: true
    }
  },
    mounted() {

    }
}
</script>

<template>
    <MainNavigation />
    <main>
        <div class="container-fluid margin-container">
          <div class="row"> 
            <h3 class="text-dark mb-0" >{{ $t("settings") }}</h3>
          </div>
          
          <!-- Bootstrap tabs (data-bs-toggle="tab"), switched entirely client-side -
               all tab panes below are always in the DOM, Bootstrap just toggles
               which one is visible. "Communication" groups several tabs behind
               one dropdown instead of a flat tab list, since they'd otherwise
               overflow the tab bar. -->
          <ul class="nav nav-tabs" id="myTab" role="tablist">
          <li class="nav-item" role="presentation">
            <button class="nav-link active" id="measurements-tab" data-bs-toggle="tab" data-bs-target="#measurements" type="button" role="tab" aria-controls="measurements" aria-selected="true">{{ $t("measurements") }}</button>
          </li>
          <li class="nav-item dropdown">
            <a class="nav-link dropdown-toggle" data-bs-toggle="dropdown" href="#" role="button" aria-expanded="false">{{ $t("communication") }}</a>
            <ul class="dropdown-menu">
              <li><a class="dropdown-item" id="mqtt-tab" data-bs-toggle="tab" data-bs-target="#mqtt" type="button" role="tab" aria-controls="mqtt" aria-selected="false">{{ $t("mqtt") }}</a></li>
              <li><a class="dropdown-item" id="smartpicloud-tab" data-bs-toggle="tab" data-bs-target="#smartpicloud" type="button" role="tab" aria-controls="smartpicloud" aria-selected="false">{{ $t("smartpicloud") }}</a></li>
              <li><a class="dropdown-item" id="ftp-tab" data-bs-toggle="tab" data-bs-target="#ftp" type="button" role="tab" aria-controls="ftp" aria-selected="false">{{ $t("ftp") }}</a></li>
              <li><a class="dropdown-item" id="modbus-tab" data-bs-toggle="tab" data-bs-target="#modbus" type="button" role="tab" aria-controls="modbus" aria-selected="false">{{ $t("modbus") }}</a></li>
              <li><a class="dropdown-item" id="energymeter-tab" data-bs-toggle="tab" data-bs-target="#energymeter" type="button" role="tab" aria-controls="energymeter" aria-selected="false">{{ $t("energymeterprotocol") }}</a></li>
            </ul>
          </li>
          <li class="nav-item" role="presentation">
            <button class="nav-link" id="database-tab" data-bs-toggle="tab" data-bs-target="#database" type="button" role="tab" aria-controls="database" aria-selected="false">{{ $t("database") }}</button>
          </li>
          <li class="nav-item" role="presentation">
            <button class="nav-link" id="defaultsettings-tab" data-bs-toggle="tab" data-bs-target="#defaultsettings" type="button" role="tab" aria-controls="defaultsettings" aria-selected="false">{{ $t("defaultsettings") }}</button>
          </li>
          <li class="nav-item" role="presentation">
            <button class="nav-link" id="expertsettings-tab" data-bs-toggle="tab" data-bs-target="#expertsettings" type="button" role="tab" aria-controls="expertsettings" aria-selected="false">{{ $t("expertsettings") }}</button>
          </li>
          <li class="nav-item" role="presentation">
            <button class="nav-link" id="networksettings-tab" data-bs-toggle="tab" data-bs-target="#networksettings" type="button" role="tab" aria-controls="networksettings" aria-selected="false" @click="loadNetworkConfig()">{{ $t("networksettings") }} ({{ $t("betatest") }})</button>
          </li>
          <li class="nav-item" role="presentation">
            <button class="nav-link" id="users-tab" data-bs-toggle="tab" data-bs-target="#users" type="button" role="tab" aria-controls="users" aria-selected="false" @click="fetchUsers()">{{ $t("securityusers") }}</button>
          </li>
          <li class="nav-item" role="presentation">
            <button class="nav-link" id="apitokens-tab" data-bs-toggle="tab" data-bs-target="#apitokens" type="button" role="tab" aria-controls="apitokens" aria-selected="false" @click="fetchDeviceTokens()">{{ $t("apitokens") }}</button>
          </li>
          <li class="nav-item" role="presentation">
            <button class="nav-link" id="i2c-tab" data-bs-toggle="tab" data-bs-target="#i2c" type="button" role="tab" aria-controls="i2c" aria-selected="false" @click="scanI2c(); loadCal010v(); loadCal420()">{{ $t("i2c") }}</button>
          </li>
          <li class="nav-item" role="presentation">
            <button class="nav-link" id="update-tab" data-bs-toggle="tab" data-bs-target="#update" type="button" role="tab" aria-controls="update" aria-selected="false" @click="openUpdateTab()">{{ $t("update") }}</button>
          </li>
        </ul>
        <div class="tab-content w-100" id="settingsTabContent">
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! MEASUREMENT SETTINGS TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade show active w-100" id="measurements" role="tabpanel" aria-labelledby="measurements-tab">
            <div class="container">
              <!-- The current- and voltage-measurement sections below repeat the
                   same row layout once per phase (Phase 1/2/3, plus a "Neutral"
                   row for current only), each one hardcoded rather than
                   generated from a loop - indexing into smartpiACConfiguration's
                   per-field arrays (CTType[1..4], Voltage[1..3], etc.) by phase
                   number. -->
              <div class="row margint10 align-items-center">
                <h2>{{ $t("frequency") }}</h2>
              </div>
              <div class="row marginb20 align-items-center">
                <!-- <div class="col-2"><span class="label">{{ $t("frequency") }}</span></div> -->
                <div class="col-1"><button class="btn" :class="smartpiACConfiguration.PowerFrequency == 50 ? 'btn-primary' : 'btn-outline-primary'" @click="changeFrequency(50)">50Hz</button></div>
                <div class="col-1"><button class="btn" :class="smartpiACConfiguration.PowerFrequency == 60 ? 'btn-primary' : 'btn-outline-primary'" @click="changeFrequency(60)">60Hz</button></div>
              </div>
              <div class="row margint20 align-items-center">
                <h2>{{ $t("currentmeasurement") }}</h2>
              </div>
              <div class="row">
                <div class="col-1">
                  <label style="font-size: 1.1rem">Phase 1</label>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.MeasureCurrent"  class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.MeasureCurrent[1]" @change="saveACChange" role="switch" id="measureCurrent1">
                    <label class="form-check-label" for="measureCurrent1">{{ $t("measure") }}</label>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CTType" class="dropdown">
                    <button class="btn btn-outline-primary dropdown-toggle btn-dropdown-grp width100p" type="button" data-bs-toggle="dropdown" aria-expanded="false">                    
                      <span v-if="smartpiACConfiguration.CTType[1] === 'YHDC_SCT013'">{{ $t("YHDC_SCT013") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[1] === 'YHDC_SCT4333QL'">{{ $t("YHDC_SCT4333QL") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[1] === '400A/033V'">{{ $t("400A/033V") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[1] === 'X/1A'">{{ $t("X/1A") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[1] === 'X/5A'">{{ $t("X/5A") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[1] === 'X/mA'">{{ customCtLabel(1) }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[1] === 'ROGOWSKI'">{{ $t("ROGOWSKICOIL") }}</span>
                    </button>
                    <ul class="dropdown-menu width100p">
                      <li><a class="dropdown-item" href="#" @click="changeCt('YHDC_SCT013',1)">{{
                        $t("YHDC_SCT013") }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('400A/033V',1)">{{
                        $t("400A/033V")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('YHDC_SCT4333QL',1)">{{
                        $t("YHDC_SCT4333QL")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/1A',1)">{{
                        $t("X/1A")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/5A',1)">{{
                        $t("X/5A")
                      }}</a>
                      </li>
                      <!-- "600A/100mA" is deliberately not offered here: it was made for a
                           customer order with a modified burden resistor (3.75 Ohm instead
                           of the standard 7.5 Ohm) and is wrong on standard SmartPis. Such
                           CTs are set up as X/mA instead. See CTTypes in ade7878.go. -->
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/mA',1)">{{
                        $t("X/mA")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('ROGOWSKI',1)">{{
                        $t("ROGOWSKICOIL")
                      }}</a>
                      </li>
                    </ul>
                  </div>
                  <div v-if="smartpiACConfiguration.CTType">
                    <div v-if="smartpiACConfiguration.CTType[1] === 'X/1A' || smartpiACConfiguration.CTType[1] === 'X/5A' || smartpiACConfiguration.CTType[1] === 'X/mA'" class="input-group input-group-sm mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="primary-current1">{{ $t("primarycurrent") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="primary-current1"  v-model="smartpiACConfiguration.CTTypePrimaryCurrent[1]" @input="saveACChange">
                    </div>
                    <div v-if="smartpiACConfiguration.CTType[1] === 'X/mA' && smartpiACConfiguration.CTTypeSecondaryCurrent" class="input-group input-group-sm mb-3">
                      <span class="input-group-text" id="secondary-current1">{{ $t("secondarycurrent") }}</span>
                      <input type="text" inputmode="decimal" class="form-control" :class="{ 'is-invalid': !customCtValid(1) }" aria-describedby="secondary-current1" :title="$t('secondarycurrent_hint')" v-model="smartpiACConfiguration.CTTypeSecondaryCurrent[1]" @input="saveACChange">
                      <span class="input-group-text">mA</span>
                    </div>
                    <div v-if="smartpiACConfiguration.CTType[1] === 'X/mA' && customCtWarning(1)" class="alert alert-warning py-1 px-2 small" role="alert">{{ customCtWarning(1) }}</div>
                    <div v-if="smartpiACConfiguration.CTType[1] === 'ROGOWSKI'" class="input-group input-group-sm mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="rogowski-voltage1">{{ $t("rogowskivoltage") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="rogowski-voltage1"  v-model="smartpiACConfiguration.CTTypeRogowskiVoltage[1]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CalibrationfactorI">
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="calibrationfactor_i1">{{ $t("calibrationfactor") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="calibrationfactor_i1" v-model="smartpiACConfiguration.CalibrationfactorI[1]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-3">
                  <div v-if="smartpiACConfiguration.CurrentDirection" class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.CurrentDirection[1]" @change="saveACChange" role="switch" id="currentDirection1">
                    <label class="form-check-label" for="currentDirection1">{{ $t("changecurrentdirection") }}</label>
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-1">
                  <label style="font-size: 1.1rem">Phase 2</label>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.MeasureCurrent"  class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.MeasureCurrent[2]" @change="saveACChange" role="switch" id="measureCurrent2">
                    <label class="form-check-label" for="measureCurrent2">{{ $t("measure") }}</label>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CTType" class="dropdown">
                    <button class="btn btn-outline-primary dropdown-toggle btn-dropdown-grp width100p" type="button" data-bs-toggle="dropdown" aria-expanded="false">                    
                      <span v-if="smartpiACConfiguration.CTType[2] === 'YHDC_SCT013'">{{ $t("YHDC_SCT013") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[2] === 'YHDC_SCT4333QL'">{{ $t("YHDC_SCT4333QL") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[2] === '400A/033V'">{{ $t("400A/033V") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[2] === 'X/1A'">{{ $t("X/1A") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[2] === 'X/5A'">{{ $t("X/5A") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[2] === 'X/mA'">{{ customCtLabel(2) }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[2] === 'ROGOWSKI'">{{ $t("ROGOWSKICOIL") }}</span>
                    </button>
                    <ul class="dropdown-menu width100p">
                      <li><a class="dropdown-item" href="#" @click="changeCt('YHDC_SCT013',2)">{{
                        $t("YHDC_SCT013") }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('400A/033V',2)">{{
                        $t("400A/033V")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('YHDC_SCT4333QL',2)">{{
                        $t("YHDC_SCT4333QL")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/1A',2)">{{
                        $t("X/1A")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/5A',2)">{{
                        $t("X/5A")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/mA',2)">{{
                        $t("X/mA")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('ROGOWSKI',2)">{{
                        $t("ROGOWSKICOIL")
                      }}</a>
                      </li>
                    </ul>
                  </div>
                  <div v-if="smartpiACConfiguration.CTType">
                    <div v-if="smartpiACConfiguration.CTType[2] === 'X/1A' || smartpiACConfiguration.CTType[2] === 'X/5A' || smartpiACConfiguration.CTType[2] === 'X/mA'" class="input-group input-group-sm mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="primary-current2">{{ $t("primarycurrent") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="primary-current2"  v-model="smartpiACConfiguration.CTTypePrimaryCurrent[2]" @input="saveACChange">
                    </div>
                    <div v-if="smartpiACConfiguration.CTType[2] === 'X/mA' && smartpiACConfiguration.CTTypeSecondaryCurrent" class="input-group input-group-sm mb-3">
                      <span class="input-group-text" id="secondary-current2">{{ $t("secondarycurrent") }}</span>
                      <input type="text" inputmode="decimal" class="form-control" :class="{ 'is-invalid': !customCtValid(2) }" aria-describedby="secondary-current2" :title="$t('secondarycurrent_hint')" v-model="smartpiACConfiguration.CTTypeSecondaryCurrent[2]" @input="saveACChange">
                      <span class="input-group-text">mA</span>
                    </div>
                    <div v-if="smartpiACConfiguration.CTType[2] === 'X/mA' && customCtWarning(2)" class="alert alert-warning py-1 px-2 small" role="alert">{{ customCtWarning(2) }}</div>
                    <div v-if="smartpiACConfiguration.CTType[2] === 'ROGOWSKI'" class="input-group input-group-sm mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="rogowski-voltage2">{{ $t("rogowskivoltage") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="rogowski-voltage2"  v-model="smartpiACConfiguration.CTTypeRogowskiVoltage[2]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CalibrationfactorI">
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="calibrationfactor_i2">{{ $t("calibrationfactor") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="calibrationfactor_i2" v-model="smartpiACConfiguration.CalibrationfactorI[2]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-3">
                  <div v-if="smartpiACConfiguration.CurrentDirection" class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.CurrentDirection[2]" @change="saveACChange" role="switch" id="currentDirection2">
                    <label class="form-check-label" for="currentDirection2">{{ $t("changecurrentdirection") }}</label>
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-1">
                  <label style="font-size: 1.1rem">Phase 3</label>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.MeasureCurrent" class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.MeasureCurrent[3]" @change="saveACChange" role="switch" id="measureCurrent3">
                    <label class="form-check-label" for="measureCurrent3">{{ $t("measure") }}</label>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CTType" class="dropdown">
                    <button class="btn btn-outline-primary dropdown-toggle btn-dropdown-grp width100p" type="button" data-bs-toggle="dropdown" aria-expanded="false">                    
                      <span v-if="smartpiACConfiguration.CTType[3] === 'YHDC_SCT013'">{{ $t("YHDC_SCT013") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[3] === 'YHDC_SCT4333QL'">{{ $t("YHDC_SCT4333QL") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[3] === '400A/033V'">{{ $t("400A/033V") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[3] === 'X/1A'">{{ $t("X/1A") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[3] === 'X/5A'">{{ $t("X/5A") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[3] === 'X/mA'">{{ customCtLabel(3) }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[3] === 'ROGOWSKI'">{{ $t("ROGOWSKICOIL") }}</span>
                    </button>
                    <ul class="dropdown-menu width100p">
                      <li><a class="dropdown-item" href="#" @click="changeCt('YHDC_SCT013',3)">{{
                        $t("YHDC_SCT013") }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('400A/033V',3)">{{
                        $t("400A/033V")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('YHDC_SCT4333QL',3)">{{
                        $t("YHDC_SCT4333QL")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/1A',3)">{{
                        $t("X/1A")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/5A',3)">{{
                        $t("X/5A")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/mA',3)">{{
                        $t("X/mA")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('ROGOWSKI',3)">{{
                        $t("ROGOWSKICOIL")
                      }}</a>
                      </li>
                    </ul>
                  </div>
                  <div v-if="smartpiACConfiguration.CTType">
                    <div v-if="smartpiACConfiguration.CTType[3] === 'X/1A' || smartpiACConfiguration.CTType[3] === 'X/5A' || smartpiACConfiguration.CTType[3] === 'X/mA'" class="input-group input-group-sm mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="primary-current3">{{ $t("primarycurrent") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="primary-current3"  v-model="smartpiACConfiguration.CTTypePrimaryCurrent[3]" @input="saveACChange">
                    </div>
                    <div v-if="smartpiACConfiguration.CTType[3] === 'X/mA' && smartpiACConfiguration.CTTypeSecondaryCurrent" class="input-group input-group-sm mb-3">
                      <span class="input-group-text" id="secondary-current3">{{ $t("secondarycurrent") }}</span>
                      <input type="text" inputmode="decimal" class="form-control" :class="{ 'is-invalid': !customCtValid(3) }" aria-describedby="secondary-current3" :title="$t('secondarycurrent_hint')" v-model="smartpiACConfiguration.CTTypeSecondaryCurrent[3]" @input="saveACChange">
                      <span class="input-group-text">mA</span>
                    </div>
                    <div v-if="smartpiACConfiguration.CTType[3] === 'X/mA' && customCtWarning(3)" class="alert alert-warning py-1 px-2 small" role="alert">{{ customCtWarning(3) }}</div>
                    <div v-if="smartpiACConfiguration.CTType[3] === 'ROGOWSKI'" class="input-group input-group-sm mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="rogowski-voltage3">{{ $t("rogowskivoltage") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="rogowski-voltage3"  v-model="smartpiACConfiguration.CTTypeRogowskiVoltage[3]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CalibrationfactorI">
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="calibrationfactor_i3">{{ $t("calibrationfactor") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="calibrationfactor_i3" v-model="smartpiACConfiguration.CalibrationfactorI[3]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-3">
                  <div v-if="smartpiACConfiguration.CurrentDirection" class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.CurrentDirection[3]" @change="saveACChange" role="switch" id="currentDirection3">
                    <label class="form-check-label" for="currentDirection3">{{ $t("changecurrentdirection") }}</label>
                  </div>
                </div>
              </div>
              <div class="row marginb20">
                <div class="col-1">
                  <label style="font-size: 1.1rem">Neutral</label>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.MeasureCurrent" class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.MeasureCurrent[4]" @change="saveACChange" role="switch" id="measureCurrent4">
                    <label class="form-check-label" for="measureCurrent4">{{ $t("measure") }}</label>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CTType" class="dropdown">
                    <button class="btn btn-outline-primary dropdown-toggle btn-dropdown-grp width100p" type="button" data-bs-toggle="dropdown" aria-expanded="false">                    
                      <span v-if="smartpiACConfiguration.CTType[4] === 'YHDC_SCT013'">{{ $t("YHDC_SCT013") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[4] === 'YHDC_SCT4333QL'">{{ $t("YHDC_SCT4333QL") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[4] === '400A/033V'">{{ $t("400A/033V") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[4] === 'X/1A'">{{ $t("X/1A") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[4] === 'X/5A'">{{ $t("X/5A") }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[4] === 'X/mA'">{{ customCtLabel(4) }}</span>
                      <span v-else-if="smartpiACConfiguration.CTType[4] === 'ROGOWSKI'">{{ $t("ROGOWSKICOIL") }}</span>
                    </button>
                    <ul class="dropdown-menu width100p">
                      <li><a class="dropdown-item" href="#" @click="changeCt('YHDC_SCT013',4)">{{
                        $t("YHDC_SCT013") }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('400A/033V',4)">{{
                        $t("400A/033V")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('YHDC_SCT4333QL',4)">{{
                        $t("YHDC_SCT4333QL")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/1A',4)">{{
                        $t("X/1A")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/5A',4)">{{
                        $t("X/5A")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('X/mA',4)">{{
                        $t("X/mA")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeCt('ROGOWSKI',4)">{{
                        $t("ROGOWSKICOIL")
                      }}</a>
                      </li>
                    </ul>
                  </div>
                  <div v-if="smartpiACConfiguration.CTType">
                    <div v-if="smartpiACConfiguration.CTType[4] === 'X/1A' || smartpiACConfiguration.CTType[4] === 'X/5A' || smartpiACConfiguration.CTType[4] === 'X/mA'" class="input-group input-group-sm mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="primary-current4">{{ $t("primarycurrent") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="primary-current4"  v-model="smartpiACConfiguration.CTTypePrimaryCurrent[4]" @input="saveACChange">
                    </div>
                    <div v-if="smartpiACConfiguration.CTType[4] === 'X/mA' && smartpiACConfiguration.CTTypeSecondaryCurrent" class="input-group input-group-sm mb-3">
                      <span class="input-group-text" id="secondary-current4">{{ $t("secondarycurrent") }}</span>
                      <input type="text" inputmode="decimal" class="form-control" :class="{ 'is-invalid': !customCtValid(4) }" aria-describedby="secondary-current4" :title="$t('secondarycurrent_hint')" v-model="smartpiACConfiguration.CTTypeSecondaryCurrent[4]" @input="saveACChange">
                      <span class="input-group-text">mA</span>
                    </div>
                    <div v-if="smartpiACConfiguration.CTType[4] === 'X/mA' && customCtWarning(4)" class="alert alert-warning py-1 px-2 small" role="alert">{{ customCtWarning(4) }}</div>
                    <div v-if="smartpiACConfiguration.CTType[4] === 'ROGOWSKI'" class="input-group input-group-sm mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="rogowski-voltage4">{{ $t("rogowskivoltage") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="rogowski-voltage4"  v-model="smartpiACConfiguration.CTTypeRogowskiVoltage[4]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CalibrationfactorI">
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="calibrationfactor_i4">{{ $t("calibrationfactor") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="calibrationfactor_i4" v-model="smartpiACConfiguration.CalibrationfactorI[4]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-3">
                  <div v-if="smartpiACConfiguration.CurrentDirection" class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.CurrentDirection[4]" @change="saveACChange" role="switch" id="currentDirection4">
                    <label class="form-check-label" for="currentDirection4">{{ $t("changecurrentdirection") }}</label>
                  </div>
                </div>
              </div>
              <div class="row margint20">
                <h2>{{ $t("voltagemeasurement") }}</h2>
              </div>
              <div class="row">
                <div class="col-1">
                  <label style="font-size: 1.1rem">Phase 1</label>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.MeasureVoltage"  class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.MeasureVoltage[1]" @change="saveACChange" role="switch" id="measureVoltage1">
                    <label class="form-check-label" for="measureVoltage1">{{ $t("measure") }}</label>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.Voltage">
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="voltage-assumption1">{{ $t("assumption") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="voltage-assumption1" v-model="smartpiACConfiguration.Voltage[1]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CalibrationfactorU">
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="calibrationfactor_u1">{{ $t("calibrationfactor") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="calibrationfactor_u1" v-model="smartpiACConfiguration.CalibrationfactorU[1]" @input="saveACChange">
                    </div>
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-1">
                  <label style="font-size: 1.1rem">Phase 2</label>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.MeasureVoltage"  class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.MeasureVoltage[2]" @change="saveACChange" role="switch" id="measureVoltage2">
                    <label class="form-check-label" for="measureVoltage2">{{ $t("measure") }}</label>
                  </div>
                </div>
                <div class="col-2">   
                  <div v-if="smartpiACConfiguration.Voltage">        
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="voltage-assumption2">{{ $t("assumption") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="voltage-assumption2" v-model="smartpiACConfiguration.Voltage[2]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CalibrationfactorU">
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="calibrationfactor_u2">{{ $t("calibrationfactor") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="calibrationfactor_u2" v-model="smartpiACConfiguration.CalibrationfactorU[2]" @input="saveACChange">
                    </div>
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-1">
                  <label style="font-size: 1.1rem">Phase 3</label>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.MeasureVoltage"  class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.MeasureVoltage[3]" @change="saveACChange" role="switch" id="measureVoltage3">
                    <label class="form-check-label" for="measureVoltage3">{{ $t("measure") }}</label>
                  </div>
                </div>
                <div class="col-2"> 
                  <div v-if="smartpiACConfiguration.Voltage">                 
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="voltage-assumption3">{{ $t("assumption") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="voltage-assumption3" v-model="smartpiACConfiguration.Voltage[3]" @input="saveACChange">
                    </div>
                  </div>
                </div>
                <div class="col-2">
                  <div v-if="smartpiACConfiguration.CalibrationfactorU">
                    <div class="input-group mb-3">
                      <div class="input-group-prepend">
                        <span class="input-group-text" id="calibrationfactor_u3">{{ $t("calibrationfactor") }}</span>
                      </div>
                      <input type="text" class="form-control" aria-describedby="calibrationfactor_u3" v-model="smartpiACConfiguration.CalibrationfactorU[3]" @input="saveACChange">
                    </div>
                  </div>
                </div>
              </div>  
              <div class="row margint20">
                <h2>{{ $t("rogowskicoil") }}</h2>
              </div>
              <div class="row">
                <div class="col-4">
                  <label style="font-size: 1.1rem">{{ $t("integrator") }}</label>
                </div>
                <div class="col-4">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.Integrator" @change="saveACChange" role="switch" id="integratorEnabled">
                    <!-- <label class="form-check-label" for="integratorEnabled">{{ $t("active") }}</label> -->
                  </div>
                </div>
              </div>        
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! MQTT TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="mqtt" role="tabpanel" aria-labelledby="mqtt-tab">
            <div class="container">
              <div class="row margint20 align-items-center">
                <div class="col-4">
                  <label style="font-size: 1.1rem">{{ $t("mqtt") }}</label>
                </div>
                <div class="col-4">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.MQTTenabled" @change="saveChange" role="switch" id="mqttEnabled">
                    <!-- <label class="form-check-label" for="mqttEnabled">{{ $t("active") }}</label> -->
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">
                  <div v-if="smartpiConfiguration" class="dropdown">
                    <button class="btn btn-outline-primary dropdown-toggle btn-dropdown-grp width100p" type="button" data-bs-toggle="dropdown" aria-expanded="false">                    
                      <span v-if="smartpiConfiguration.MQTTbrokerscheme === 'ssl://'">ssl://</span>
                      <span v-else-if="smartpiConfiguration.MQTTbrokerscheme === 'tcp://'">tcp://</span>
                      <span v-else-if="smartpiConfiguration.MQTTbrokerscheme === 'ws://'">ws://</span>
                    </button>
                    <ul class="dropdown-menu width100p">
                      <li><a class="dropdown-item" href="#" @click="changeMQTTbrokerscheme('ssl://')">ssl://</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeMQTTbrokerscheme('tcp://')">tcp://</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeMQTTbrokerscheme('ws://')">ws://</a>
                      </li>
                    </ul>
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="mqtt-url">{{ $t("url") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="mqtt-url" v-model="smartpiConfiguration.MQTTbroker" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="mqtt-port">{{ $t("port") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="mqtt-port" v-model="smartpiConfiguration.MQTTbrokerport" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="mqtt-username">{{ $t("username") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="mqtt-username" v-model="smartpiConfiguration.MQTTuser" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="mqtt-password">{{ $t("password") }}</span>
                    </div>
                    <!-- Show/hide-password toggle, repeated (with its own boolean
                         flag) for every password field on this page: an inline
                         eye/eye-slash SVG button flips the input's type between
                         "password" and "text". -->
                    <input :type="showMQTTpass ? 'text' : 'password'" class="form-control" aria-describedby="mqtt-password" v-model="smartpiConfiguration.MQTTpass" @focus="secretFocus('MQTTpass')" @blur="secretBlur('MQTTpass')" @input="secretInput">
                    <button class="btn btn-outline-secondary" type="button" @click="showMQTTpass = !showMQTTpass" tabindex="-1">
                      <svg v-if="!showMQTTpass" xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5c-2.12 0-3.879-1.168-5.168-2.457A13.134 13.134 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0z"/></svg>
                      <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M13.359 11.238C15.06 9.72 16 8 16 8s-3-5.5-8-5.5a7.028 7.028 0 0 0-2.79.588l.77.771A5.944 5.944 0 0 1 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.134 13.134 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755-.165.165-.337.328-.517.486l.708.709z"/><path d="M11.297 9.176a3.5 3.5 0 0 0-4.474-4.474l.823.823a2.5 2.5 0 0 1 2.829 2.829l.822.822zm-2.943 1.299.822.822a3.5 3.5 0 0 1-4.474-4.474l.823.823a2.5 2.5 0 0 0 2.829 2.829z"/><path d="M3.35 5.47c-.18.16-.353.322-.518.487A13.134 13.134 0 0 0 1.172 8l.195.288c.335.48.83 1.12 1.465 1.755C4.121 11.332 5.881 12.5 8 12.5c.716 0 1.39-.133 2.02-.36l.77.772A7.029 7.029 0 0 1 8 13.5C3 13.5 0 8 0 8s.939-1.721 2.641-3.238l.708.709zm10.296 8.884-12-12 .708-.708 12 12-.708.708z"/></svg>
                    </button>
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="mqtt-topic">{{ $t("topic") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="mqtt-topic" v-model="smartpiConfiguration.MQTTtopic" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="mqtt-publishinterval">{{ $t("publishinterval") }}</span>
                    </div>
                    <input type="number" min="0" class="form-control" aria-describedby="mqtt-publishinterval" :placeholder="$t('publishinterval_hint')" v-model="smartpiConfiguration.MQTTinterval" @input="saveChange">
                  </div>
                </div>
              </div>
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! SMARTPICLOUD TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="smartpicloud" role="tabpanel" aria-labelledby="smartpicloud-tab">
            <div class="container">
              <div class="row margint20 align-items-center">
                <div class="col-4">
                  <label style="font-size: 1.1rem">{{ $t("smartpicloud") }}</label>
                </div>
                <div class="col-4">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.SmartpicloudEnabled" @change="saveChange" role="switch" id="smartpicloudEnabled">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">
                  <div v-if="smartpiConfiguration" class="dropdown">
                    <button class="btn btn-outline-primary dropdown-toggle btn-dropdown-grp width100p" type="button" data-bs-toggle="dropdown" aria-expanded="false">
                      <span v-if="smartpiConfiguration.SmartpicloudMQTTbrokerscheme === 'ssl://'">ssl://</span>
                      <span v-else-if="smartpiConfiguration.SmartpicloudMQTTbrokerscheme === 'tcp://'">tcp://</span>
                      <span v-else-if="smartpiConfiguration.SmartpicloudMQTTbrokerscheme === 'ws://'">ws://</span>
                    </button>
                    <ul class="dropdown-menu width100p">
                      <li><a class="dropdown-item" href="#" @click="changeSmartpicloudMQTTbrokerscheme('ssl://')">ssl://</a></li>
                      <li><a class="dropdown-item" href="#" @click="changeSmartpicloudMQTTbrokerscheme('tcp://')">tcp://</a></li>
                      <li><a class="dropdown-item" href="#" @click="changeSmartpicloudMQTTbrokerscheme('ws://')">ws://</a></li>
                    </ul>
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpicloud-url">{{ $t("url") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="smartpicloud-url" v-model="smartpiConfiguration.SmartpicloudMQTTbroker" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpicloud-port">{{ $t("port") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="smartpicloud-port" v-model="smartpiConfiguration.SmartpicloudMQTTbrokerport" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpicloud-username">{{ $t("username") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="smartpicloud-username" v-model="smartpiConfiguration.SmartpicloudMQTTuser" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpicloud-password">{{ $t("password") }}</span>
                    </div>
                    <input :type="showSmartpicloudMQTTpass ? 'text' : 'password'" class="form-control" aria-describedby="smartpicloud-password" v-model="smartpiConfiguration.SmartpicloudMQTTpass" @focus="secretFocus('SmartpicloudMQTTpass')" @blur="secretBlur('SmartpicloudMQTTpass')" @input="secretInput">
                    <button class="btn btn-outline-secondary" type="button" @click="showSmartpicloudMQTTpass = !showSmartpicloudMQTTpass" tabindex="-1">
                      <svg v-if="!showSmartpicloudMQTTpass" xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5c-2.12 0-3.879-1.168-5.168-2.457A13.134 13.134 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0z"/></svg>
                      <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M13.359 11.238C15.06 9.72 16 8 16 8s-3-5.5-8-5.5a7.028 7.028 0 0 0-2.79.588l.77.771A5.944 5.944 0 0 1 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.134 13.134 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755-.165.165-.337.328-.517.486l.708.709z"/><path d="M11.297 9.176a3.5 3.5 0 0 0-4.474-4.474l.823.823a2.5 2.5 0 0 1 2.829 2.829l.822.822zm-2.943 1.299.822.822a3.5 3.5 0 0 1-4.474-4.474l.823.823a2.5 2.5 0 0 0 2.829 2.829z"/><path d="M3.35 5.47c-.18.16-.353.322-.518.487A13.134 13.134 0 0 0 1.172 8l.195.288c.335.48.83 1.12 1.465 1.755C4.121 11.332 5.881 12.5 8 12.5c.716 0 1.39-.133 2.02-.36l.77.772A7.029 7.029 0 0 1 8 13.5C3 13.5 0 8 0 8s.939-1.721 2.641-3.238l.708.709zm10.296 8.884-12-12 .708-.708 12 12-.708.708z"/></svg>
                    </button>
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpicloud-topic">{{ $t("topic") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="smartpicloud-topic" v-model="smartpiConfiguration.SmartpicloudMQTTtopic" readonly style="background-color: #e9ecef; color: #6c757d;">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpicloud-qos">{{ $t("mqttqos") }}</span>
                    </div>
                    <input type="number" min="0" max="2" class="form-control" aria-describedby="smartpicloud-qos" v-model="smartpiConfiguration.SmartpicloudMQTTQoS" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpicloud-publishinterval">{{ $t("publishinterval") }}</span>
                    </div>
                    <input type="number" min="0" class="form-control" aria-describedby="smartpicloud-publishinterval" :placeholder="$t('publishinterval_hint')" v-model="smartpiConfiguration.SmartpicloudMQTTinterval" @input="saveChange">
                  </div>
                </div>
              </div>
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! FTP TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="ftp" role="tabpanel" aria-labelledby="ftp-tab">            
            <div class="container">
              <div class="row margint20 align-items-center">
                <div class="col-4">
                  <label style="font-size: 1.1rem">{{ $t("ftp") }}</label>
                </div>
                <div class="col-4">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.FTPupload" @change="saveChange" role="switch" id="ftpUpload">
                    <!-- <label class="form-check-label" for="ftpUpload">{{ $t("active") }}</label> -->
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="ftp-server">{{ $t("url") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="ftp-server" v-model="smartpiConfiguration.FTPserver" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="ftp-username">{{ $t("username") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="ftp-username" v-model="smartpiConfiguration.FTPuser" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="ftp-password">{{ $t("password") }}</span>
                    </div>
                    <input :type="showFTPpass ? 'text' : 'password'" class="form-control" aria-describedby="ftp-password" v-model="smartpiConfiguration.FTPpass" @focus="secretFocus('FTPpass')" @blur="secretBlur('FTPpass')" @input="secretInput">
                    <button class="btn btn-outline-secondary" type="button" @click="showFTPpass = !showFTPpass" tabindex="-1">
                      <svg v-if="!showFTPpass" xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5c-2.12 0-3.879-1.168-5.168-2.457A13.134 13.134 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0z"/></svg>
                      <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M13.359 11.238C15.06 9.72 16 8 16 8s-3-5.5-8-5.5a7.028 7.028 0 0 0-2.79.588l.77.771A5.944 5.944 0 0 1 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.134 13.134 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755-.165.165-.337.328-.517.486l.708.709z"/><path d="M11.297 9.176a3.5 3.5 0 0 0-4.474-4.474l.823.823a2.5 2.5 0 0 1 2.829 2.829l.822.822zm-2.943 1.299.822.822a3.5 3.5 0 0 1-4.474-4.474l.823.823a2.5 2.5 0 0 0 2.829 2.829z"/><path d="M3.35 5.47c-.18.16-.353.322-.518.487A13.134 13.134 0 0 0 1.172 8l.195.288c.335.48.83 1.12 1.465 1.755C4.121 11.332 5.881 12.5 8 12.5c.716 0 1.39-.133 2.02-.36l.77.772A7.029 7.029 0 0 1 8 13.5C3 13.5 0 8 0 8s.939-1.721 2.641-3.238l.708.709zm10.296 8.884-12-12 .708-.708 12 12-.708.708z"/></svg>
                    </button>
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="ftp-path">{{ $t("path") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="ftp-path" v-model="smartpiConfiguration.FTPpath" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-3">
                  {{ $t("csvfile") }}
                </div>
                <div class="col-3">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.FTPcsv" @change="saveChange" role="switch" id="ftpCsv">
                    <!-- <label class="form-check-label" for="ftpCsv">{{ $t("active") }}</label> -->
                  </div>
                </div>
                <div class="col-3">
                  {{ $t("xmlfile") }}
                </div>
                <div class="col-3">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.FTPxml" @change="saveChange" role="switch" id="ftpXml">
                    <!-- <label class="form-check-label" for="ftpXml">{{ $t("active") }}</label> -->
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="csv-decimal-divider">{{ $t("csvdecimaldivider") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="csv-decimal-divider" v-model="smartpiConfiguration.CSVdecimalpoint" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="csv-time-format">{{ $t("csvtimeformat") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="csv-time-format" v-model="smartpiConfiguration.CSVtimeformat" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row margint20">
                <div class="col-12">
                  <label style="font-size: 1.1rem">{{ $t("ftp_schedule") }}</label>
                </div>
                <div class="col-12 text-muted">
                  {{ $t("ftp_schedule_hint") }}
                </div>
              </div>
              <div class="row margint10 align-items-center">
                <div class="col-auto">
                  <button type="button" class="btn btn-outline-primary btn-sm" @click="setFtpHourly()">{{ $t("ftp_schedule_hourly") }}</button>
                </div>
                <div class="col-auto">
                  <button type="button" class="btn btn-outline-secondary btn-sm" @click="clearFtpHours()">{{ $t("ftp_schedule_none") }}</button>
                </div>
              </div>
              <!-- Two aligned rows of 12 hours each (00:00-11:00, then 12:00-23:00),
                   so hour h and hour h+12 sit in the same column, one above the
                   other - easier to scan than one long wrapped list. -->
              <div class="row margint10 text-center g-0" v-if="smartpiConfiguration.FTPsendtimes">
                <div class="col-1" v-for="h in 12" :key="'ftpsendtime-' + (h - 1)">
                  <label class="form-check-label d-block small" :for="'ftpsendtime-' + (h - 1)">{{ String(h - 1).padStart(2, '0') }}:00</label>
                  <input class="form-check-input" type="checkbox" :id="'ftpsendtime-' + (h - 1)" v-model="smartpiConfiguration.FTPsendtimes[h - 1]" @change="saveChange">
                </div>
              </div>
              <div class="row margint10 text-center g-0" v-if="smartpiConfiguration.FTPsendtimes">
                <div class="col-1" v-for="h in 12" :key="'ftpsendtime-' + (h + 11)">
                  <label class="form-check-label d-block small" :for="'ftpsendtime-' + (h + 11)">{{ String(h + 11).padStart(2, '0') }}:00</label>
                  <input class="form-check-input" type="checkbox" :id="'ftpsendtime-' + (h + 11)" v-model="smartpiConfiguration.FTPsendtimes[h + 11]" @change="saveChange">
                </div>
              </div>
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! MODBUS TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="modbus" role="tabpanel" aria-labelledby="modbus-tab">
            <div class="container">
              <div class="row margint20 align-items-center">
                <div class="col-3">
                  <label style="font-size: 1.1rem">{{ $t("modbustcp") }}</label>
                </div>
                <div class="col-3">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.ModbusTCPenabled" @change="saveChange" role="switch" id="modbusTcpEnabled">
                    <!-- <label class="form-check-label" for="modbusTcpEnabled">{{ $t("active") }}</label> -->
                  </div>
                </div>
                <div class="col-3">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="modbustcp-address">{{ $t("address") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="modbustcp-address" v-model="smartpiConfiguration.ModbusTCPAddress" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row margint20 align-items-center">
                <div class="col-3">
                  <label style="font-size: 1.1rem">{{ $t("modbusrtu") }} <br> {{ $t("onlysmartpi31") }}</label>
                </div>
                <div class="col-3">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.ModbusRTUenabled" @change="saveChange" role="switch" id="modbusRtuEnabled">
                    <!-- <label class="form-check-label" for="modbusRtuEnabled">{{ $t("active") }}</label> -->
                  </div>
                </div>
                <div class="col-3">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="modbustcp-address">{{ $t("address") }}</span>
                    </div>
                    <input type="number" class="form-control" aria-describedby="modbusrtu-address" v-model="smartpiConfiguration.ModbusRTUAddress" @input="saveChange">
                  </div>
                </div>
                <div class="col-3">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="modbusrtu-address">{{ $t("interface") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="modbusrtu-address" v-model="smartpiConfiguration.ModbusRTUDevice" @input="saveChange">
                  </div>
                </div>
              </div>
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! ENERGYMETER TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="energymeter" role="tabpanel" aria-labelledby="energymeter-tab">
            <div class="container">
              <div class="row margint20 align-items-center">
                <div class="col-4">
                  <label style="font-size: 1.1rem">{{ $t("energymeterprotocol") }}</label>
                </div>
                <div class="col-4">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.EmeterEnabled" @change="saveACChange" role="switch" id="emeterEnabled">
                    <!-- <label class="form-check-label" for="emeterEnabled">{{ $t("active") }}</label> -->
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-6">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="emeter-multicast-address">{{ $t("energymetermulticastaddress") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="emeter-multicast-address" v-model="smartpiACConfiguration.EmeterMulticastAddress" @input="saveACChange">
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="emeter-multicast-port">{{ $t("energymetermulticastport") }}</span>
                    </div>
                    <input type="number" class="form-control" aria-describedby="emeter-multicast-port" v-model="smartpiACConfiguration.EmeterMulticastPort" @input="saveACChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-6">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="emeter-serial">{{ $t("serialnumber") }}</span>
                    </div>
                    <input type="number" class="form-control" aria-describedby="emeter-serial" v-model="smartpiACConfiguration.EmeterSerial" @input="saveACChange">
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="emeter-susyid">{{ $t("energymetersusyid") }}</span>
                    </div>
                    <input type="number" class="form-control" aria-describedby="emeter-susyid" v-model="smartpiACConfiguration.EmeterSusyID" @input="saveACChange">
                  </div>
                </div>
              </div>
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! DATABASE SETTINGS TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="database" role="tabpanel" aria-labelledby="database-tab">
            <div class="container">
              <div class="row margint20 align-items-center">
                <div class="col-4">
                  <label style="font-size: 1.1rem">{{ $t("database") }}</label>
                </div>
                <div class="col-2">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.DatabaseEnabled" @change="saveChange" role="switch" id="databaseEnabled">
                    <!-- <label class="form-check-label" for="databaseEnabled">{{ $t("active") }}</label> -->
                  </div>
                </div>
                <div class="col-2">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="influx-version">{{ $t("influxversion") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="influx-version" readonly v-model="smartpiConfiguration.Influxversion" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-6">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="influx-api-token">{{ $t("influxapitoken") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="influx-api-token" v-model="smartpiConfiguration.InfluxAPIToken" @focus="secretFocus('InfluxAPIToken')" @blur="secretBlur('InfluxAPIToken')" @input="secretInput">
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="influx-url">{{ $t("influxurl") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="influx-url" v-model="smartpiConfiguration.Influxdatabase" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-6">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="influx-org">{{ $t("influxorg") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="influx-org" v-model="smartpiConfiguration.InfluxOrg" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="influx-bucket">{{ $t("influxbucket") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="influx-bucket" v-model="smartpiConfiguration.InfluxBucket" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-6">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="influx-username">{{ $t("influxusername") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="influx-username" v-model="smartpiConfiguration.Influxuser" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="influx-password">{{ $t("influxpassword") }}</span>
                    </div>
                    <input :type="showInfluxpassword ? 'text' : 'password'" class="form-control" aria-describedby="influx-password" v-model="smartpiConfiguration.Influxpassword" @focus="secretFocus('Influxpassword')" @blur="secretBlur('Influxpassword')" @input="secretInput">
                    <button class="btn btn-outline-secondary" type="button" @click="showInfluxpassword = !showInfluxpassword" tabindex="-1">
                      <svg v-if="!showInfluxpassword" xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5c-2.12 0-3.879-1.168-5.168-2.457A13.134 13.134 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0z"/></svg>
                      <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M13.359 11.238C15.06 9.72 16 8 16 8s-3-5.5-8-5.5a7.028 7.028 0 0 0-2.79.588l.77.771A5.944 5.944 0 0 1 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.134 13.134 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755-.165.165-.337.328-.517.486l.708.709z"/><path d="M11.297 9.176a3.5 3.5 0 0 0-4.474-4.474l.823.823a2.5 2.5 0 0 1 2.829 2.829l.822.822zm-2.943 1.299.822.822a3.5 3.5 0 0 1-4.474-4.474l.823.823a2.5 2.5 0 0 0 2.829 2.829z"/><path d="M3.35 5.47c-.18.16-.353.322-.518.487A13.134 13.134 0 0 0 1.172 8l.195.288c.335.48.83 1.12 1.465 1.755C4.121 11.332 5.881 12.5 8 12.5c.716 0 1.39-.133 2.02-.36l.77.772A7.029 7.029 0 0 1 8 13.5C3 13.5 0 8 0 8s.939-1.721 2.641-3.238l.708.709zm10.296 8.884-12-12 .708-.708 12 12-.708.708z"/></svg>
                    </button>
                  </div>
                </div>
              </div>
              <div class="row margint20 align-items-center">
                <div class="col-4">
                  <label style="font-size: 1.1rem">{{ $t("minutebasedstorage") }}</label>
                </div>
                <div class="col-2">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiACConfiguration.StoreSamples" @change="saveACChange" role="switch" id="storeSamples">
                    <!-- <label class="form-check-label" for="storeSamples">{{ $t("active") }}</label> -->
                  </div>
                </div>
                <div class="col-4">
                  <label style="font-size: 1.1rem">{{ $t("samplebasedstorage") }}</label>
                </div>
              </div>
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! BASE SETTINGS TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="defaultsettings" role="tabpanel" aria-labelledby="defaultsettings-tab">
            <div class="container">
              <div class="row margint20">
                <div class="col-6">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpi-serial">{{ $t("serialnumber") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="smartpi-serial" v-model="smartpiConfiguration.Serial" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpi-name">{{ $t("devicename") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="smartpi-name" v-model="smartpiConfiguration.Name" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-2">         
                  {{ $t("devicelocation") }}
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpi-lat">{{ $t("lat") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="smartpi-lat" v-model="smartpiConfiguration.Lat" @input="saveChange">
                  </div>
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="smartpi-lng">{{ $t("lng") }}</span>
                    </div>
                    <input type="text" class="form-control" aria-describedby="smartpi-lng" v-model="smartpiConfiguration.Lng" @input="saveChange">
                  </div>
                </div>
              </div>
              <div class="row">
                <div class="col-2">         
                  {{ $t("webserver") }}
                </div>
                <div class="col-4">         
                  <div class="input-group mb-3">
                    <div class="input-group-prepend">
                      <span class="input-group-text" id="webserver-port">{{ $t("port") }}</span>
                    </div>
                    <input type="number" class="form-control" aria-describedby="webserver-port" v-model="smartpiConfiguration.WebserverPort" @input="saveChange">
                  </div>
                </div>
              </div>
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! EXPERT SETTINGS TAB !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="expertsettings" role="tabpanel" aria-labelledby="expertsettings-tab">
            <div class="container">
              <div class="row margint20">
                <div class="col-2">         
                  {{ $t("loglevel") }}
                </div>
                <div class="col-2">
                  <div v-if="smartpiConfiguration.LogLevel" class="dropdown">
                    <button class="btn btn-outline-primary dropdown-toggle btn-dropdown-grp width100p" type="button" data-bs-toggle="dropdown" aria-expanded="false">                    
                      <span v-if="smartpiConfiguration.LogLevel === 'error'">{{ $t("error") }}</span>
                      <span v-else-if="smartpiConfiguration.LogLevel === 'info'">{{ $t("info") }}</span>
                      <span v-else-if="smartpiConfiguration.LogLevel === 'debug'">{{ $t("debug") }}</span>
                      <span v-else-if="smartpiConfiguration.LogLevel === 'fatal'">{{ $t("fatal") }}</span>
                      <span v-else-if="smartpiConfiguration.LogLevel === 'panic'">{{ $t("panic") }}</span>
                      <span v-else-if="smartpiConfiguration.LogLevel === 'warning'">{{ $t("warning") }}</span>
                    </button>
                    <ul class="dropdown-menu width100p">
                      <li><a class="dropdown-item" href="#" @click="changeLoglevel('debug')">{{
                        $t("debug") }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeLoglevel('info')">{{
                        $t("info")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeLoglevel('warning')">{{
                        $t("warning")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeLoglevel('error')">{{
                        $t("error")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeLoglevel('panic')">{{
                        $t("panic")
                      }}</a>
                      </li>
                      <li><a class="dropdown-item" href="#" @click="changeLoglevel('fatal')">{{
                        $t("fatal")
                      }}</a>
                      </li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! NETWORKSETTIINGS !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <!-- !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!! -->
          <div class="tab-pane fade w-100" id="networksettings" role="tabpanel" aria-labelledby="networksettings-tab">
            <div class="container">
              <div class="row margint10 align-items-center">
                <h2>{{ $t("networksettings") }} ({{ $t("betatest") }})</h2>
              </div>
              <!-- One block per network connection/interface, each listing its
                   addresses with a delete icon (manual addresses only, and only
                   when more than one remains - see removeIp()'s comment) plus
                   an inline "add address" form toggled per-connection via
                   addIpLine[connection.Name] (+ icon below). -->
              <div class="row margint20 align-items-center" v-for="(connection, index) in networkConnections">

                <div class="row">
                  <div class="col-3">{{ connection.Name }}</div>
                  <div class="col-1">{{ connection.Device }}</div>
                  <div class="col-1">{{ connection.State }}</div>
                  <div class="col-6">
                    <div class="row margint10" v-for="(address, index) in connection.ConnectionAddresses">
                      <div class="col-3">{{ address.Ipv4Address }}/{{ address.CidrSuffix }}</div>
                      <div class="col-2">{{ address.IpMethod }}</div>
                      <div class="col-2">
                        <a class="l-nav_link marginb0 paddingt0" href="#" v-if="(address.IpMethod == 'manual') && (connection.ConnectionAddresses.length > 1)" @click="removeIp(connection.Name,address.Ipv4Address,address.CidrSuffix)"><i class="icon-trash"></i></a>
                      </div>
                    </div>
                  </div>
                  <div class="col-1">
                    <!-- Earlier approach was a Bootstrap modal (#addIpModal, at
                         the bottom of this file) for adding an address; that was
                         abandoned in favor of the simpler inline toggle below,
                         but the unused modal markup (with its own unwired
                         "Save changes" button) was never removed. -->
                    <!-- <a class="l-nav_link" href="#" @click="addIpDialog(connection.Name)"><i class="icon-plus"></i></a> -->
                    <!-- <button type="button" class="btn btn-link" data-bs-toggle="modal" data-bs-target="#addIpModal">
                      <i class="icon-plus"></i>
                    </button> -->
                    <button type="button" class="btn btn-outline-success btn-sm" :title="$t('network_addaddress')" :aria-label="$t('network_addaddress')" :aria-expanded="!!addIpLine[connection.Name]" @click="addIpLine[connection.Name] = !addIpLine[connection.Name]">+</button>
                  </div>
                </div>

                <div class="row marginr0 marginl0" v-if="addIpLine[connection.Name]">


                  <div class="row">

                    <div class="col-3"></div>
                    <div class="col-1"></div>
                    <div class="col-1"></div>
                    <div class="col-6">
                      <div class="row">
                        <div class="col-3">        
                          {{ $t("ipaddress") }}:
                        </div>
                        <div class="col-3">
                          {{ $t("cidrsuffix") }}:
                        </div>
                        <div class="col-2">
                          
                        </div>
                      </div>
                    </div>
                  </div>

                  <div class="row">

                  <div class="col-3"></div>
                  <div class="col-1"></div>
                  <div class="col-1"></div>
                  <div class="col-6">
                    <div class="row">
                      <div class="col-3">                    
                        <input type="text" class="form-control" placeholder="" v-model="newIpAddress" aria-label="ip-address" aria-describedby="basic-addon1">
                      </div>
                      <div class="col-2">
                        <input type="text" class="form-control" v-model="newCIDRSuffix" aria-label="ip-address" aria-describedby="basic-addon1">
                      </div>
                      <div class="col-2">
                        <a class="l-nav_link marginb0" href="#" @click="addIp(connection.Name)"><i class="icon-save"></i></a>
                      </div>
                    </div>
                  </div>

                </div>

                </div>

              </div>
            </div>
          </div>

          <!-- API tokens for other programs and devices (Node-RED and
               similar) to reach this SmartPi's API. Unlike the session
               token issued at login, a token created here never expires -
               it is valid until deleted here, which is the only way to
               revoke it (see TokenVerifyMiddleWare on the server, which
               checks the token store on every request). -->
          <div class="tab-pane fade w-100" id="users" role="tabpanel" aria-labelledby="users-tab">
            <div class="container">
              <div class="row margint10 align-items-center">
                <h2>{{ $t("security") }}</h2>
              </div>
              <!-- secure_values in /etc/smartpi: measured values (dashboard,
                   charts, CSV export and their API) only after login or with
                   a values:read API token, see RequireLoginIfSecure -->
              <div class="row margint10 align-items-center">
                <div class="col-4">
                  <label for="secureValues" style="font-size: 1.1rem">{{ $t("security_securevalues") }}</label>
                </div>
                <div class="col-4">
                  <div class="form-check form-switch form-switch-md">
                    <input class="form-check-input" type="checkbox" v-model="smartpiConfiguration.SecureValues" @change="saveChange" role="switch" id="secureValues">
                  </div>
                </div>
              </div>
              <div class="row margint10">
                <p class="text-muted">{{ $t("security_securevalues_hint") }}</p>
              </div>

              <div class="row margint10 align-items-center">
                <h2>{{ $t("users") }}</h2>
              </div>
              <div class="row margint10">
                <p>{{ $t("users_intro") }}</p>
              </div>

              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">{{ $t("users_username") }}</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="users.length === 0">
                    <td colspan="2" class="text-muted">{{ $t("users_empty") }}</td>
                  </tr>
                  <template v-for="user in users" :key="user.username">
                    <tr>
                      <td>{{ user.username }}</td>
                      <td>
                        <a class="l-nav_link marginb0 paddingt0" href="#" @click="toggleChangePassword(user.username)">{{ $t("users_changepassword") }}</a>
                      </td>
                    </tr>
                    <tr v-if="changePasswordOpen[user.username]">
                      <td colspan="2">
                        <div class="row align-items-center">
                          <div class="col-3">
                            <div class="input-group mb-3">
                              <div class="input-group-prepend">
                                <span class="input-group-text">{{ $t("users_newpassword") }}</span>
                              </div>
                              <input :type="changePasswordVisible[user.username] ? 'text' : 'password'" class="form-control" v-model="changePasswordValue[user.username]">
                            </div>
                          </div>
                          <div class="col-3">
                            <div class="input-group mb-3">
                              <div class="input-group-prepend">
                                <span class="input-group-text">{{ $t("users_confirmpassword") }}</span>
                              </div>
                              <input :type="changePasswordVisible[user.username] ? 'text' : 'password'" class="form-control" v-model="changePasswordConfirm[user.username]">
                              <button class="btn btn-outline-secondary" type="button" @click="changePasswordVisible[user.username] = !changePasswordVisible[user.username]" tabindex="-1">
                                <svg v-if="!changePasswordVisible[user.username]" xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5c-2.12 0-3.879-1.168-5.168-2.457A13.134 13.134 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0z"/></svg>
                                <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M13.359 11.238C15.06 9.72 16 8 16 8s-3-5.5-8-5.5a7.028 7.028 0 0 0-2.79.588l.77.771A5.944 5.944 0 0 1 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.134 13.134 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755-.165.165-.337.328-.517.486l.708.709z"/><path d="M11.297 9.176a3.5 3.5 0 0 0-4.474-4.474l.823.823a2.5 2.5 0 0 1 2.829 2.829l.822.822zm-2.943 1.299.822.822a3.5 3.5 0 0 1-4.474-4.474l.823.823a2.5 2.5 0 0 0 2.829 2.829z"/><path d="M3.35 5.47c-.18.16-.353.322-.518.487A13.134 13.134 0 0 0 1.172 8l.195.288c.335.48.83 1.12 1.465 1.755C4.121 11.332 5.881 12.5 8 12.5c.716 0 1.39-.133 2.02-.36l.77.772A7.029 7.029 0 0 1 8 13.5C3 13.5 0 8 0 8s.939-1.721 2.641-3.238l.708.709zm10.296 8.884-12-12 .708-.708 12 12-.708.708z"/></svg>
                              </button>
                            </div>
                          </div>
                          <div class="col-1">
                            <a class="l-nav_link marginb0" href="#" @click="changeUserPassword(user.username)"><i class="icon-save"></i></a>
                          </div>
                          <div class="col-5" v-if="changePasswordError[user.username] || changePasswordSuccess[user.username]">
                            <span v-if="changePasswordError[user.username]" class="text-danger">{{ changePasswordError[user.username] }}</span>
                            <span v-else class="text-success">{{ changePasswordSuccess[user.username] }}</span>
                          </div>
                        </div>
                      </td>
                    </tr>
                  </template>
                </tbody>
              </table>

              <!-- Inline "create user" form, same open/close-toggle idiom as
                   the API tokens tab's "create token" form. -->
              <div class="row align-items-center">
                <div class="col-auto margint10">
                  <button type="button" class="btn btn-outline-success btn-sm" :aria-expanded="showCreateUser" @click="showCreateUser = !showCreateUser">+ {{ $t("users_createuser") }}</button>
                </div>
              </div>

              <div class="row marginr0 marginl0" v-if="showCreateUser">
                <div class="row margint10 align-items-center">
                  <div class="col-3">
                    <input type="text" class="form-control" :placeholder="$t('users_username')" v-model="newUsername" aria-label="new-username">
                  </div>
                  <div class="col-3">
                    <div class="input-group">
                      <input :type="showNewUserPassword ? 'text' : 'password'" class="form-control" :placeholder="$t('users_newpassword')" v-model="newUserPassword" aria-label="new-user-password">
                      <button class="btn btn-outline-secondary" type="button" @click="showNewUserPassword = !showNewUserPassword" tabindex="-1">
                        <svg v-if="!showNewUserPassword" xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M16 8s-3-5.5-8-5.5S0 8 0 8s3 5.5 8 5.5S16 8 16 8zM1.173 8a13.133 13.133 0 0 1 1.66-2.043C4.12 4.668 5.88 3.5 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.133 13.133 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755C11.879 11.332 10.119 12.5 8 12.5c-2.12 0-3.879-1.168-5.168-2.457A13.134 13.134 0 0 1 1.172 8z"/><path d="M8 5.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4.5 8a3.5 3.5 0 1 1 7 0 3.5 3.5 0 0 1-7 0z"/></svg>
                        <svg v-else xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16"><path d="M13.359 11.238C15.06 9.72 16 8 16 8s-3-5.5-8-5.5a7.028 7.028 0 0 0-2.79.588l.77.771A5.944 5.944 0 0 1 8 3.5c2.12 0 3.879 1.168 5.168 2.457A13.134 13.134 0 0 1 14.828 8c-.058.087-.122.183-.195.288-.335.48-.83 1.12-1.465 1.755-.165.165-.337.328-.517.486l.708.709z"/><path d="M11.297 9.176a3.5 3.5 0 0 0-4.474-4.474l.823.823a2.5 2.5 0 0 1 2.829 2.829l.822.822zm-2.943 1.299.822.822a3.5 3.5 0 0 1-4.474-4.474l.823.823a2.5 2.5 0 0 0 2.829 2.829z"/><path d="M3.35 5.47c-.18.16-.353.322-.518.487A13.134 13.134 0 0 0 1.172 8l.195.288c.335.48.83 1.12 1.465 1.755C4.121 11.332 5.881 12.5 8 12.5c.716 0 1.39-.133 2.02-.36l.77.772A7.029 7.029 0 0 1 8 13.5C3 13.5 0 8 0 8s.939-1.721 2.641-3.238l.708.709zm10.296 8.884-12-12 .708-.708 12 12-.708.708z"/></svg>
                      </button>
                    </div>
                  </div>
                  <div class="col-3">
                    <input :type="showNewUserPassword ? 'text' : 'password'" class="form-control" :placeholder="$t('users_confirmpassword')" v-model="newUserPasswordConfirm" aria-label="new-user-password-confirm">
                  </div>
                  <div class="col-1">
                    <a class="l-nav_link marginb0" href="#" @click="createUser()"><i class="icon-save"></i></a>
                  </div>
                </div>
                <div class="row" v-if="createUserError">
                  <div class="col-9 text-danger">{{ createUserError }}</div>
                </div>
              </div>

            </div>
          </div>

          <div class="tab-pane fade w-100" id="apitokens" role="tabpanel" aria-labelledby="apitokens-tab">
            <div class="container">
              <div class="row margint10 align-items-center">
                <h2>{{ $t("apitokens") }}</h2>
              </div>
              <div class="row margint10">
                <p>{{ $t("apitokens_intro") }}</p>
              </div>

              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">{{ $t("apitokens_label") }}</th>
                    <th scope="col">{{ $t("apitokens_scopes") }}</th>
                    <th scope="col">{{ $t("apitokens_created") }}</th>
                    <th scope="col">{{ $t("apitokens_lastused") }}</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="deviceTokens.length === 0">
                    <td colspan="5" class="text-muted">{{ $t("apitokens_empty") }}</td>
                  </tr>
                  <tr v-for="token in deviceTokens" :key="token.id">
                    <td>
                      {{ token.label }}<br>
                      <code>{{ token.secret }}</code>
                    </td>
                    <td>
                      <span v-for="scope in token.scopes" :key="scope" class="badge text-bg-secondary marginr10">{{ scopeLabel(scope) }}</span>
                    </td>
                    <td>{{ new Date(token.createdAt).toLocaleString() }}</td>
                    <td>{{ formatLastUsed(token.lastUsedAt) }}</td>
                    <td>
                      <a class="l-nav_link marginb0 paddingt0" href="#" @click="deleteDeviceToken(token.id)"><i class="icon-trash"></i></a>
                    </td>
                  </tr>
                </tbody>
              </table>

              <!-- Inline "create token" form, same open/close-toggle idiom as
                   the network tab's "add address" form above. -->
              <div class="row align-items-center">
                <div class="col-auto margint10">
                  <button type="button" class="btn btn-outline-success btn-sm" :aria-expanded="showCreateToken" @click="showCreateToken = !showCreateToken">+ {{ $t("apitokens_create") }}</button>
                </div>
              </div>

              <div class="row marginr0 marginl0" v-if="showCreateToken">
                <div class="row margint10">
                  <div class="col-4">
                    <input type="text" class="form-control" :placeholder="$t('apitokens_labelplaceholder')" v-model="newTokenLabel" aria-label="token-label">
                  </div>
                  <div class="col-6">
                    <div class="form-check form-check-inline" v-for="scope in availableScopes" :key="scope">
                      <input class="form-check-input" type="checkbox" :id="'scope-' + scope" :value="scope" v-model="newTokenScopes">
                      <label class="form-check-label" :for="'scope-' + scope">{{ scopeLabel(scope) }}</label>
                    </div>
                  </div>
                  <div class="col-1">
                    <a class="l-nav_link marginb0" href="#" @click="createDeviceToken()"><i class="icon-save"></i></a>
                  </div>
                </div>
              </div>

            </div>
          </div>

          <div class="tab-pane fade w-100" id="i2c" role="tabpanel" aria-labelledby="i2c-tab">
            <div class="container">
              <div class="row margint10 align-items-center">
                <h2>{{ $t("i2c") }}</h2>
              </div>
              <div class="row margint10">
                <p>{{ $t("modules_intro") }}</p>
              </div>

              <!-- I2C bus scan -->
              <div class="card margint10">
                <div class="card-header d-flex flex-wrap align-items-center gap-3">
                  <h3 class="h5 mb-0 me-auto">{{ $t("i2c_scan_title") }}</h3>
                  <span class="text-muted" v-if="i2cScan.bus">{{ $t("i2c_bus") }}: <code>{{ i2cScan.bus }}</code></span>
                  <button type="button" class="btn btn-sm btn-outline-primary" :disabled="i2cScanning" @click="scanI2c()">
                    {{ i2cScanning ? $t("i2c_scanning") : $t("i2c_scan") }}
                  </button>
                </div>
                <div class="card-body">
                  <p class="text-muted">{{ $t("i2c_intro") }}</p>
                  <div class="alert alert-danger mb-0" role="alert" v-if="i2cScanError">{{ $t("i2c_error") }}</div>
                  <table class="table mb-0" v-else-if="i2cScan.devices">
                    <thead>
                      <tr>
                        <th scope="col">{{ $t("i2c_address") }}</th>
                        <th scope="col">{{ $t("i2c_status") }}</th>
                        <th scope="col">{{ $t("i2c_hint") }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-if="i2cScan.devices.length === 0">
                        <td colspan="3" class="text-muted">{{ $t("i2c_empty") }}</td>
                      </tr>
                      <tr v-for="device in i2cScan.devices" :key="device.address">
                        <td><code>{{ device.address }}</code></td>
                        <td>
                          <span class="badge" :class="i2cStatusBadgeClass(device.status)">
                            {{ device.status === 'in_use' ? $t("i2c_status_inuse") : $t("i2c_status_detected") }}
                          </span>
                        </td>
                        <td>
                          <span v-if="i2cHintText(device)" class="text-muted fst-italic">{{ i2cHintText(device) }}</span>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- 0-10V output module: address and calibration status, the
                   calibration assistant itself collapsed below (per output,
                   set 1 V and 9 V, type in what the meter shows, the
                   gain/offset fit is stored on the SmartPi, admin only). -->
              <div class="card margint20">
                <div class="card-header">
                  <h3 class="h5 mb-0">{{ $t("mod010v_title") }}</h3>
                </div>
                <div class="card-body">
                  <div class="row align-items-center g-2">
                    <div class="col-auto">
                      <div class="input-group">
                        <span class="input-group-text">{{ $t("i2c_address") }}</span>
                        <input type="text" class="form-control" style="max-width: 7em" v-model.trim="cal010v.address" :aria-label="'cal010v-address'" :title="$t('module_address_hint')" @change="loadCal010v()" @keyup.enter="($event.target as HTMLInputElement).blur()">
                      </div>
                    </div>
                    <div class="col-auto" v-if="cal010v.current">
                      <span class="badge" :class="cal010v.calibrated ? 'bg-success' : 'bg-secondary'">
                        {{ cal010v.calibrated ? $t("cal010v_iscalibrated") : $t("cal010v_none") }}
                      </span>
                    </div>
                  </div>
                  <div class="alert alert-danger margint10 mb-0" role="alert" v-if="cal010v.error">{{ cal010v.error }}</div>
                  <div class="alert alert-success margint10 mb-0" role="alert" v-if="cal010v.info">{{ cal010v.info }}</div>

                  <div class="accordion margint10" v-if="cal010v.current">
                    <div class="accordion-item">
                      <h4 class="accordion-header">
                        <button type="button" class="accordion-button" :class="{ collapsed: !cal010v.open }" :aria-expanded="cal010v.open" aria-controls="cal010v-body" @click="cal010v.open = !cal010v.open">
                          {{ $t("cal010v") }}
                        </button>
                      </h4>
                      <div id="cal010v-body" class="accordion-collapse" v-show="cal010v.open">
                        <div class="accordion-body">
                          <p>{{ $t("cal010v_intro") }}</p>
                          <div class="table-responsive">
                            <table class="table align-middle">
                              <thead>
                                <tr>
                                  <th scope="col">{{ $t("cal010v_output") }}</th>
                                  <th scope="col">{{ $t("cal010v_current") }}</th>
                                  <th scope="col" v-for="v in cal010v.points" :key="v">{{ $t("cal010v_point", { v: v }) }}</th>
                                  <th scope="col">{{ $t("cal010v_new") }}</th>
                                </tr>
                              </thead>
                              <tbody>
                                <tr v-for="(row, i) in cal010v.rows" :key="i">
                                  <td>{{ i + 1 }}</td>
                                  <td><small class="text-nowrap">{{ formatCal010v(cal010v.current[i]) }}</small></td>
                                  <td v-for="(v, p) in cal010v.points" :key="v">
                                    <div class="input-group input-group-sm" style="min-width: 14em">
                                      <button type="button" class="btn btn-outline-success" :disabled="row.busy" @click="setCal010vPoint(i, p)">{{ $t("cal010v_set", { v: v }) }}</button>
                                      <input type="text" inputmode="decimal" class="form-control" :placeholder="$t('cal010v_measured')" v-model="row.measured[p]" :disabled="row.nominal[p] === null" :aria-label="'cal010v-out' + (i + 1) + '-' + v">
                                    </div>
                                  </td>
                                  <td>
                                    <small class="text-nowrap text-success" v-if="cal010vFit(i)">{{ formatCal010v(cal010vFit(i)) }}</small>
                                    <small class="text-danger" v-else-if="cal010vFit(i) === undefined">{{ $t("cal010v_implausible") }}</small>
                                  </td>
                                </tr>
                              </tbody>
                            </table>
                          </div>
                          <div class="d-flex flex-wrap gap-2">
                            <button type="button" class="btn btn-success" @click="saveCal010v()">{{ $t("cal010v_save") }}</button>
                            <button type="button" class="btn btn-outline-secondary" @click="zeroCal010v()">{{ $t("cal010v_zero") }}</button>
                            <button type="button" class="btn btn-outline-danger" v-if="cal010v.calibrated" @click="deleteCal010v()">{{ $t("cal010v_delete") }}</button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- 4-20mA output module: same layout, one output, points 4 and 20 mA. -->
              <div class="card margint20 marginb20">
                <div class="card-header">
                  <h3 class="h5 mb-0">{{ $t("mod420_title") }}</h3>
                </div>
                <div class="card-body">
                  <div class="row align-items-center g-2">
                    <div class="col-auto">
                      <div class="input-group">
                        <span class="input-group-text">{{ $t("i2c_address") }}</span>
                        <input type="text" class="form-control" style="max-width: 7em" v-model.trim="cal420.address" :aria-label="'cal420-address'" :title="$t('module_address_hint')" @change="loadCal420()" @keyup.enter="($event.target as HTMLInputElement).blur()">
                      </div>
                    </div>
                    <div class="col-auto" v-if="cal420.current">
                      <span class="badge" :class="cal420.calibrated ? 'bg-success' : 'bg-secondary'">
                        {{ cal420.calibrated ? $t("cal010v_iscalibrated") : $t("cal010v_none") }}
                      </span>
                    </div>
                    <div class="col-auto text-muted" v-if="cal420.calibrated">
                      <small>{{ formatCal420(cal420.current) }}</small>
                    </div>
                  </div>
                  <div class="alert alert-danger margint10 mb-0" role="alert" v-if="cal420.error">{{ cal420.error }}</div>
                  <div class="alert alert-success margint10 mb-0" role="alert" v-if="cal420.info">{{ cal420.info }}</div>

                  <div class="accordion margint10" v-if="cal420.current">
                    <div class="accordion-item">
                      <h4 class="accordion-header">
                        <button type="button" class="accordion-button" :class="{ collapsed: !cal420.open }" :aria-expanded="cal420.open" aria-controls="cal420-body" @click="cal420.open = !cal420.open">
                          {{ $t("cal420") }}
                        </button>
                      </h4>
                      <div id="cal420-body" class="accordion-collapse" v-show="cal420.open">
                        <div class="accordion-body">
                          <p>{{ $t("cal420_intro") }}</p>
                          <div class="row g-2 align-items-center">
                            <div class="col-auto" v-for="(v, p) in cal420.points" :key="v">
                              <div class="input-group" style="min-width: 16em">
                                <button type="button" class="btn btn-outline-success" :disabled="cal420.busy" @click="setCal420Point(p)">{{ $t("cal420_set", { v: v }) }}</button>
                                <input type="text" inputmode="decimal" class="form-control" :placeholder="$t('cal420_measured')" v-model="cal420.measured[p]" :disabled="cal420.nominal[p] === null" :aria-label="'cal420-' + v">
                              </div>
                            </div>
                            <div class="col-auto">
                              <small class="text-nowrap text-success" v-if="cal420Fit()">{{ $t("cal010v_new") }}: {{ formatCal420(cal420Fit()) }}</small>
                              <small class="text-danger" v-else-if="cal420Fit() === undefined">{{ $t("cal010v_implausible") }}</small>
                            </div>
                          </div>
                          <div class="d-flex flex-wrap gap-2 margint10">
                            <button type="button" class="btn btn-success" @click="saveCal420()">{{ $t("cal010v_save") }}</button>
                            <button type="button" class="btn btn-outline-secondary" @click="minCal420()">{{ $t("cal420_min") }}</button>
                            <button type="button" class="btn btn-outline-danger" v-if="cal420.calibrated" @click="deleteCal420()">{{ $t("cal010v_delete") }}</button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="tab-pane fade w-100" id="update" role="tabpanel" aria-labelledby="update-tab">
            <div class="container">
              <div class="row margint10 align-items-center">
                <h2>{{ $t("update") }}</h2>
              </div>

              <div class="row margint10">
                <div class="col-auto">
                  <strong>{{ $t("update_running_version") }}:</strong> {{ updateRunningVersion }}
                </div>
                <div class="col-auto">
                  <strong>{{ $t("update_installed_version") }}:</strong> {{ updateInstalledVersion || $t("update_installed_version_none") }}
                </div>
              </div>

              <div class="row margint10" v-if="updateError">
                <div class="alert alert-danger" role="alert">{{ updateError }}</div>
              </div>

              <!-- Job status panel, shared by the .deb upload and the apt-install actions below (only one job runs at a time). -->
              <div class="row margint10" v-if="updateJob && updateJob.startedAt">
                <div class="col-12">
                  <h5>
                    {{ $t("update_job_status") }}
                    <span class="badge" :class="updateJobBadgeClass(updateJob.state)">{{ updateJob.state }}</span>
                  </h5>
                  <p class="text-muted mb-1" v-if="updateJob.package">
                    {{ updateJob.package }} {{ updateJob.previousVersion }} &rarr; {{ updateJob.targetVersion }}
                  </p>
                  <p class="text-muted mb-1" v-else-if="updateJob.packages && updateJob.packages.length">
                    {{ updateJob.packages.join(', ') }}
                  </p>
                  <pre class="border rounded p-2" style="max-height: 300px; overflow-y: auto; background-color: #f8f9fa;">{{ updateJob.log }}</pre>
                </div>
              </div>

              <hr>

              <div class="row margint10 align-items-center">
                <h4>{{ $t("update_upload_title") }}</h4>
              </div>
              <div class="row margint10 align-items-center">
                <div class="col-auto">
                  <input type="file" class="form-control" accept=".deb" @change="onUpdateFileSelected" :disabled="isUpdateJobRunning()">
                </div>
                <div class="col-auto">
                  <button type="button" class="btn btn-outline-primary" :disabled="!updateFile || updateUploading || isUpdateJobRunning()" @click="uploadUpdatePackage()">
                    {{ updateUploading ? $t("update_uploading") : $t("update_upload") }}
                  </button>
                </div>
              </div>

              <hr>

              <div class="row margint10 align-items-center">
                <h4>{{ $t("update_apt_title") }}</h4>
              </div>

              <div class="row margint10 align-items-center">
                <div class="col-auto">
                  <button type="button" class="btn btn-outline-primary" :disabled="aptRefreshing || isUpdateJobRunning()" @click="aptRefresh()">
                    {{ aptRefreshing ? $t("update_apt_refreshing") : $t("update_apt_refresh") }}
                  </button>
                </div>
              </div>
              <div class="row margint10" v-if="aptRefreshError">
                <div class="alert alert-danger" role="alert">{{ aptRefreshError }}</div>
              </div>

              <div class="row margint10 align-items-center">
                <div class="col-4">
                  <input type="text" class="form-control" :placeholder="$t('update_apt_search_placeholder')" v-model="aptSearchQuery" @keyup.enter="aptSearch()">
                </div>
                <div class="col-auto">
                  <button type="button" class="btn btn-outline-primary" :disabled="aptSearching" @click="aptSearch()">
                    {{ aptSearching ? $t("update_apt_searching") : $t("update_apt_search") }}
                  </button>
                </div>
              </div>
              <div class="row margint10" v-if="aptSearchError">
                <div class="alert alert-danger" role="alert">{{ aptSearchError }}</div>
              </div>
              <table class="table" v-if="aptSearchResults.length > 0">
                <thead>
                  <tr>
                    <th scope="col">{{ $t("update_apt_name") }}</th>
                    <th scope="col">{{ $t("update_apt_description") }}</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="pkg in aptSearchResults" :key="pkg.name">
                    <td>{{ pkg.name }}</td>
                    <td>{{ pkg.description }}</td>
                    <td>
                      <button type="button" class="btn btn-sm btn-outline-primary" :disabled="isUpdateJobRunning()" @click="aptInstall(pkg.name)">{{ $t("update_apt_install") }}</button>
                    </td>
                  </tr>
                </tbody>
              </table>

              <div class="row margint10 align-items-center">
                <div class="col-auto">
                  <h5 class="mb-0">{{ $t("update_apt_upgradable_title") }}</h5>
                </div>
                <div class="col-auto" v-if="aptUpgradable.length > 0">
                  <button type="button" class="btn btn-outline-primary btn-sm" :disabled="isUpdateJobRunning()" @click="aptUpgradeAll()">
                    {{ $t("update_apt_upgrade_all") }}
                  </button>
                </div>
              </div>
              <div class="row margint10" v-if="aptUpgradableError">
                <div class="alert alert-danger" role="alert">{{ aptUpgradableError }}</div>
              </div>
              <table class="table">
                <thead>
                  <tr>
                    <th scope="col">{{ $t("update_apt_name") }}</th>
                    <th scope="col">{{ $t("update_apt_currentversion") }}</th>
                    <th scope="col">{{ $t("update_apt_newversion") }}</th>
                    <th scope="col"></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="aptUpgradableLoading">
                    <td colspan="4" class="text-muted">{{ $t("update_apt_upgradable_loading") }}</td>
                  </tr>
                  <tr v-else-if="aptUpgradable.length === 0 && !aptUpgradableError">
                    <td colspan="4" class="text-muted">{{ $t("update_apt_upgradable_empty") }}</td>
                  </tr>
                  <tr v-for="pkg in aptUpgradable" :key="pkg.name">
                    <td>{{ pkg.name }}</td>
                    <td>{{ pkg.currentVersion }}</td>
                    <td>{{ pkg.newVersion }}</td>
                    <td>
                      <button type="button" class="btn btn-sm btn-outline-primary" :disabled="isUpdateJobRunning()" @click="aptInstall(pkg.name, pkg.newVersion)">{{ $t("update_apt_install") }}</button>
                    </td>
                  </tr>
                </tbody>
              </table>

            </div>
          </div>

        </div>
      </div>
    </main>

    <!-- Modal: unused leftover, see the note above the network tab's "+" button
         - nothing in this file opens it anymore, and its content is still the
         generic Bootstrap example markup ("Modal title", "...", unwired "Save
         changes" button). -->
<div class="modal fade" id="addIpModal" tabindex="-1" role="dialog" aria-labelledby="exampleModalLabel" aria-hidden="true">
  <div class="modal-dialog" role="document">
    <div class="modal-content">
      <div class="modal-header">
        <h5 class="modal-title" id="exampleModalLabel">Modal title</h5>
        <button type="button" class="modal-close" data-bs-dismiss="modal" aria-label="Close">
          <span aria-hidden="true">x</span>
        </button>
      </div>
      <div class="modal-body">
        ...
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button>
        <button type="button" class="btn btn-primary">Save changes</button>
      </div>
    </div>
  </div>
</div>

</template>