// SAME / EAS codes: who sent it, what it is, which part of a county.
'use strict';

const ORIGINATORS = { WXR: 'National Weather Service', CIV: 'Civil authorities', EAS: 'Broadcast station (EAS)', PEP: 'National (Primary Entry Point)' };

// kind: warning / watch / statement / emergency / test / other
const EVENTS = {
  TOR: ['Tornado Warning', 'warning'], TOA: ['Tornado Watch', 'watch'],
  SVR: ['Severe Thunderstorm Warning', 'warning'], SVA: ['Severe Thunderstorm Watch', 'watch'], SVS: ['Severe Weather Statement', 'statement'],
  FFW: ['Flash Flood Warning', 'warning'], FFA: ['Flash Flood Watch', 'watch'], FFS: ['Flash Flood Statement', 'statement'],
  FLW: ['Flood Warning', 'warning'], FLA: ['Flood Watch', 'watch'], FLS: ['Flood Statement', 'statement'],
  WSW: ['Winter Storm Warning', 'warning'], WSA: ['Winter Storm Watch', 'watch'], BZW: ['Blizzard Warning', 'warning'],
  HWW: ['High Wind Warning', 'warning'], HWA: ['High Wind Watch', 'watch'], EWW: ['Extreme Wind Warning', 'warning'],
  HUW: ['Hurricane Warning', 'warning'], HUA: ['Hurricane Watch', 'watch'], HLS: ['Hurricane Statement', 'statement'],
  TRW: ['Tropical Storm Warning', 'warning'], TRA: ['Tropical Storm Watch', 'watch'],
  SSW: ['Storm Surge Warning', 'warning'], SSA: ['Storm Surge Watch', 'watch'],
  TSW: ['Tsunami Warning', 'warning'], TSA: ['Tsunami Watch', 'watch'],
  SMW: ['Special Marine Warning', 'warning'], SPS: ['Special Weather Statement', 'statement'],
  DSW: ['Dust Storm Warning', 'warning'], SQW: ['Snow Squall Warning', 'warning'], FRW: ['Fire Warning', 'warning'],
  AVW: ['Avalanche Warning', 'warning'], AVA: ['Avalanche Watch', 'watch'], EQW: ['Earthquake Warning', 'warning'], VOW: ['Volcano Warning', 'warning'],
  CEM: ['Civil Emergency Message', 'emergency'], CDW: ['Civil Danger Warning', 'emergency'], EVI: ['Evacuation Immediate', 'emergency'],
  SPW: ['Shelter in Place Warning', 'emergency'], LEW: ['Law Enforcement Warning', 'emergency'], LAE: ['Local Area Emergency', 'emergency'],
  HMW: ['Hazardous Materials Warning', 'emergency'], NUW: ['Nuclear Power Plant Warning', 'emergency'], RHW: ['Radiological Hazard Warning', 'emergency'],
  TOE: ['911 Telephone Outage Emergency', 'emergency'], CAE: ['Child Abduction Emergency', 'emergency'], BLU: ['Blue Alert', 'emergency'],
  EAN: ['Emergency Action Notification (national)', 'emergency'], NIC: ['National Information Center', 'other'],
  ADR: ['Administrative Message', 'other'], NMN: ['Network Message Notification', 'other'],
  RWT: ['Required Weekly Test', 'test'], RMT: ['Required Monthly Test', 'test'], NPT: ['National Periodic Test', 'test'], DMO: ['Practice / Demo', 'test']
};
const PARTS = ['whole county', 'northwest', 'north', 'northeast', 'west', 'central', 'east', 'southwest', 'south', 'southeast'];

module.exports = { ORIGINATORS, EVENTS, PARTS };
