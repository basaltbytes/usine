UPDATE `usine_item_projections` SET `source` = 'github.' || `source` WHERE `source` IN ('issue', 'pr');
